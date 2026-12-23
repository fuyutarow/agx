import { refuse, type WorkspaceError, StepFailed } from "#src/errors.ts";
import { Result } from "better-result";
import { onPathAsync } from "@agx/shared/system.ts";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { validateSlug } from "@agx/shared/slug.ts";
import {
  readConfig,
  reportReadyPlan,
  type Config,
  type Repo,
} from "#src/config.ts";
import { enterStep } from "#src/deadline.ts";
import { recordWorkspace } from "#src/workspace-index.ts";
import { jjWorkspace } from "#src/jj-workspace.ts";
import { runStep } from "#src/subprocess.ts";
import {
  checkGraveyard,
  common,
  exec,
  jjOut,
  legacyWorkspaceName,
  removalGuard,
  resolveRepo,
  updateStale,
  withLock,
  workspaceNames,
  untrackMiseWorkspace,
  type Graveyard,
} from "#src/workspace.ts";

export type AddOptions = {
  slug: string;
  rev?: string | undefined;
  noFetch?: boolean | undefined;
  repo: string;
  reuse?: boolean | undefined;
  json?: boolean | undefined;
};

async function installMissingMiseTools(
  dir: string,
): Promise<Result<void, WorkspaceError>> {
  const missing = await exec(["mise", "install", "--dry-run-code"], dir);
  if (missing.isErr())
    return refuse(`mise install --dry-run-code: ${missing.error.message}`);
  if (missing.value.code === 0) return Result.ok(undefined);
  if (missing.value.code !== 1)
    return Result.err(
      new StepFailed({
        message: `mise install --dry-run-code failed (exit ${missing.value.code}): ${missing.value.err.trim()}`,
        code: missing.value.code,
      }),
    );
  const installed = await exec(["mise", "install"], dir);
  if (installed.isErr())
    return refuse(`mise install: ${installed.error.message}`);
  if (installed.value.code === 0) return Result.ok(undefined);
  return Result.err(
    new StepFailed({
      message: `mise install failed (exit ${installed.value.code}): ${installed.value.err.trim()}`,
      code: installed.value.code,
    }),
  );
}

export type AddBaseReceipt = {
  change_id: string;
  commit_id: string;
  ref: string;
  fetch_succeeded: boolean | null;
  fetch: "succeeded" | "unfetched" | "no remote" | "explicit --rev";
};

export type AddResult = {
  workspace: string;
  policy_source: string;
  base?: AddBaseReceipt;
};

/** Runs in the coordinator's environment, before a sandboxed worker receives the path. */
async function readyWorkspace(
  dir: string,
  cfg: Config,
  json: boolean,
): Promise<Result<void, WorkspaceError>> {
  enterStep("workspace readiness");
  const current = await updateStale(dir);
  if (current.isErr()) return current;
  const sparse = await jjOut(
    ["sparse", "set", "--clear", "--add", "."],
    dir,
    false,
  );
  if (sparse.isErr()) return sparse;
  let hasMiseConfig = false;
  for (const name of ["mise.toml", ".mise.toml"]) {
    const config = join(dir, name);
    if (!(await Bun.file(config).exists())) continue;
    hasMiseConfig = true;
    if (Bun.which("mise") === null)
      return refuse("mise is not on PATH: mise run install:tools");
    const trusted = await exec(["mise", "trust", config], dir);
    if (trusted.isErr())
      return refuse(`mise trust ${config}: ${trusted.error.message}`);
    if (trusted.value.code !== 0)
      return Result.err(
        new StepFailed({
          message: `mise trust ${config} failed (exit ${trusted.value.code}): ${trusted.value.err.trim()}`,
          code: trusted.value.code,
        }),
      );
    process.stderr.write(`ws: ready: trusted ${config}\n`);
  }
  if (hasMiseConfig) {
    const installed = await installMissingMiseTools(dir);
    if (installed.isErr()) return installed;
  }
  for (const command of cfg.ready) {
    process.stderr.write(`ws: ready: ${command}\n`);
    const ran = await runStep(["sh", "-c", command], dir, {
      output: json ? "json" : "inherit",
    });
    if (ran.isErr()) return ran;
    if (ran.value.code !== 0)
      return Result.err(
        new StepFailed({
          message: `readiness command failed (exit ${ran.value.code}): ${command}`,
          code: ran.value.code,
        }),
      );
  }
  return Result.ok(undefined);
}

async function commitId(
  repo: Repo,
  rev: string,
): Promise<Result<string, WorkspaceError>> {
  const result = await jjOut(
    ["log", "--no-graph", "-r", rev, "-T", "commit_id"],
    repo.backing,
    true,
  );
  return result.isOk() ? Result.ok(result.value.trim()) : result;
}

async function trunkBookmark(
  repo: Repo,
  trunk: string,
  remotes: string[],
): Promise<Result<string, WorkspaceError>> {
  if (/^[A-Za-z0-9_./-]+$/u.test(trunk)) return Result.ok(trunk);
  const result = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      trunk,
      "-T",
      'bookmarks.map(|b| b.name()).join("\\n")',
    ],
    repo.backing,
    true,
  );
  if (result.isErr()) return result;
  const name = result.value.trim().split("\n").find(Boolean) ?? "";
  // A bookmark name never carries its remote: name@origin is the remote-tracking copy of name.
  const remote = remotes.find((candidate) => name.endsWith(`@${candidate}`));
  return Result.ok(
    remote === undefined ? name : name.slice(0, -(remote.length + 1)),
  );
}

const short = (commit: string): string => commit.slice(0, 12);

/** Commit ids the local bookmark targets: none (absent), one, or several (conflicted). */
async function localTrunkCommits(
  repo: Repo,
  bookmark: string,
): Promise<Result<string[], WorkspaceError>> {
  const result = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `bookmarks(exact:${JSON.stringify(bookmark)})`,
      "-T",
      'commit_id ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  return result.isOk()
    ? Result.ok(result.value.split("\n").filter((line) => line !== ""))
    : result;
}

async function remoteTrunk(
  repo: Repo,
  bookmark: string,
  remotes: string[],
): Promise<Result<{ ref: string; commit: string }, WorkspaceError>> {
  const local = await localTrunkCommits(repo, bookmark);
  if (local.isOk() && local.value.length > 1)
    return refuse(
      `trunk bookmark ${JSON.stringify(bookmark)} is conflicted: it targets ${local.value.map(short).join(", ")}; resolve it with jj bookmark set ${bookmark} -r <commit> or pass --rev <commit> explicitly`,
    );
  const orderedRemotes = [
    "origin",
    ...remotes.filter((remote) => remote !== "origin"),
  ];
  for (const remote of orderedRemotes) {
    const ref = `${bookmark}@${remote}`;
    const commit = await commitId(repo, ref);
    if (commit.isOk() && commit.value !== "")
      return Result.ok({ ref, commit: commit.value });
  }
  const only = local.isOk() ? local.value[0] : undefined;
  const have =
    only === undefined
      ? "no local bookmark either"
      : `local ${bookmark} is ${short(only)}, not on any remote`;
  return refuse(
    `no remote-tracking trunk bookmark found for ${JSON.stringify(bookmark)} on ${orderedRemotes.join(", ")} (${have}); fetch the trunk bookmark, push ${bookmark} to a remote, pass --rev explicitly, or set [ws].trunk in agx.toml`,
  );
}

type TrunkRelation = {
  kind: "same" | "ahead" | "behind" | "diverged" | "none";
  local: string | undefined;
};

async function trunkRelation(
  repo: Repo,
  bookmark: string,
  remote: { ref: string; commit: string },
): Promise<TrunkRelation> {
  const local = await localTrunkCommits(repo, bookmark);
  const only = local.isOk() ? local.value[0] : undefined;
  if (only === undefined) return { kind: "none", local: undefined };
  if (only === remote.commit) return { kind: "same", local: only };
  const nonEmpty = async (revset: string): Promise<boolean> => {
    const found = await jjOut(
      ["log", "--no-graph", "-r", revset, "-T", "commit_id"],
      repo.backing,
      true,
    );
    return found.isOk() && found.value.trim() !== "";
  };
  if (await nonEmpty(`${remote.commit} & ::${only}`))
    return { kind: "ahead", local: only };
  if (await nonEmpty(`${only} & ::${remote.commit}`))
    return { kind: "behind", local: only };
  return { kind: "diverged", local: only };
}

const write = (line: string) => process.stderr.write(`ws: ${line}\n`);

async function warnTrunkCopyDifferences(
  repo: Repo,
  bookmark: string,
  remote: { ref: string; commit: string },
  relation: TrunkRelation,
): Promise<void> {
  const { local } = relation;
  const both =
    local === undefined
      ? ""
      : `local ${bookmark} ${short(local)} and ${remote.ref} ${short(remote.commit)}`;
  if (relation.kind === "ahead")
    write(
      `${both}: local is ahead; basing on local ${bookmark} (push ${bookmark} to publish it)`,
    );
  if (relation.kind === "behind")
    write(`warning: ${both}: local is behind; using ${remote.ref}`);
  const gitCopy = await commitId(repo, `${bookmark}@git`);
  if (
    gitCopy.isOk() &&
    gitCopy.value !== "" &&
    gitCopy.value !== remote.commit &&
    gitCopy.value !== local
  )
    write(
      `warning: ${bookmark}@git ${short(gitCopy.value)} differs from ${remote.ref} ${short(remote.commit)}; using ${remote.ref}`,
    );
}

async function resolveAddBase(
  repo: Repo,
  trunk: string,
  noFetch: boolean,
): Promise<
  Result<{ rev: string | undefined; receipt: AddBaseReceipt }, WorkspaceError>
> {
  const listed = await jjOut(["git", "remote", "list"], repo.backing, true);
  if (listed.isErr()) return listed;
  const remotes = listed.value
    .split("\n")
    .map((line) => line.trim().split(/\s+/u)[0] ?? "")
    .filter((remote) => remote !== "");
  let fetchSucceeded: boolean | null = null;
  if (remotes.length > 0 && !noFetch) {
    enterStep("fetch trunk remotes");
    const fetched = await exec(
      ["jj", "--no-pager", "--color=never", "git", "fetch", "--all-remotes"],
      repo.backing,
      undefined,
      30_000,
    );
    if (fetched.isErr())
      return Result.err(
        new StepFailed({
          message: `jj git fetch --all-remotes failed: ${fetched.error.message}; repair remote connectivity or retry with --no-fetch to use an explicitly unfetched base`,
          code: StepFailed.is(fetched.error) ? fetched.error.code : 1,
        }),
      );
    if (fetched.value.code !== 0)
      return refuse(
        `jj git fetch --all-remotes failed (exit ${fetched.value.code}): ${fetched.value.err.trim()}; repair remote connectivity or retry with --no-fetch to use an explicitly unfetched base`,
      );
    fetchSucceeded = true;
  }
  if (remotes.length > 0 && noFetch) fetchSucceeded = false;

  let baseRef = trunk;
  let selectedRev: string | undefined = baseRef;
  let receiptRef = baseRef;
  if (remotes.length === 0) {
    // Preserve jj workspace add's historical default parent when no remote exists.
    // trunk() may resolve to root() even while the working copy has useful content.
    baseRef = "@";
    selectedRev = undefined;
    receiptRef = "jj default (@)";
  }
  if (remotes.length > 0) {
    const bookmark = await trunkBookmark(repo, trunk, remotes);
    if (bookmark.isErr()) return bookmark;
    if (bookmark.value === "")
      return refuse(
        `cannot identify a bookmark for configured trunk ${JSON.stringify(trunk)}; set [ws].trunk in agx.toml to a bookmark name`,
      );
    const remote = await remoteTrunk(repo, bookmark.value, remotes);
    if (remote.isErr()) return remote;
    const relation = await trunkRelation(repo, bookmark.value, remote.value);
    const name = bookmark.value;
    if (relation.kind === "diverged" && relation.local !== undefined) {
      const local = short(relation.local);
      const remoteShort = short(remote.value.commit);
      return refuse(
        `trunk bookmark ${JSON.stringify(name)} has diverged: local ${name} ${local} and ${remote.value.ref} ${remoteShort} are not ancestors of each other; pass --rev ${local} to base on the local commit, or --rev ${remoteShort} to base on the remote, or move the local bookmark with jj bookmark set ${name} -r ${remoteShort}`,
      );
    }
    await warnTrunkCopyDifferences(
      repo,
      bookmark.value,
      remote.value,
      relation,
    );
    baseRef = remote.value.ref;
    const ancestor = await jjOut(
      [
        "log",
        "--no-graph",
        "-r",
        `${remote.value.ref} & ::${bookmark.value}`,
        "-T",
        "commit_id",
      ],
      repo.backing,
      true,
    );
    if (ancestor.isOk() && ancestor.value.trim() === remote.value.commit)
      baseRef = bookmark.value;
    selectedRev = baseRef;
    receiptRef = baseRef;
  }
  const baseIds = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      baseRef,
      "-T",
      'change_id ++ "\\t" ++ commit_id',
    ],
    repo.backing,
    true,
  );
  if (baseIds.isErr()) return baseIds;
  const [change_id, commit_id] = baseIds.value.trim().split("\t");
  if (change_id === undefined || commit_id === undefined)
    return refuse(`cannot read base identifiers from ${baseRef}`);
  let fetch: AddBaseReceipt["fetch"] = "no remote";
  if (fetchSucceeded === true) fetch = "succeeded";
  else if (fetchSucceeded === false) fetch = "unfetched";
  return Result.ok({
    rev: selectedRev,
    receipt: {
      change_id,
      commit_id,
      ref: receiptRef,
      fetch_succeeded: fetchSucceeded,
      fetch,
    },
  });
}

async function bury(
  graveyard: Graveyard,
  dir: string,
  commit: string,
): Promise<Result<void, WorkspaceError>> {
  // The directory still contains its store pointer after forget. Recheck before moving it.
  const repo = resolveRepo(dir);
  if (repo.isErr()) return repo;
  const allowed = await removalGuard(repo.value, dir, commit);
  if (allowed.isErr()) return allowed;
  if (Bun.which("rip") === null)
    return refuse("rip is not on PATH: mise run install:tools");
  const ran = await exec(["rip", dir], dirname(dir), {
    GRAVEYARD: graveyard.path,
    RIP_GRAVEYARD: graveyard.path,
  });
  if (ran.isErr()) return refuse(`rip ${dir}: ${ran.error.message}`);
  return ran.value.code === 0
    ? Result.ok(undefined)
    : refuse(`rip ${dir} failed: ${ran.value.err.trim()}`);
}

export async function forgetAndBury(
  repo: Repo,
  graveyard: Graveyard,
  name: string,
  dir: string,
  abandon = false,
): Promise<Result<boolean, WorkspaceError>> {
  const burialTip = await jjOut(
    ["log", "--no-graph", "-r", `${name}@`, "-T", "commit_id"],
    repo.backing,
    true,
  );
  if (burialTip.isErr()) return burialTip;
  const tip = abandon
    ? await jjOut(
        [
          "log",
          "--no-graph",
          "-r",
          `${name}@`,
          "-T",
          'commit_id ++ "\\t" ++ immutable',
        ],
        repo.backing,
        true,
      )
    : Result.ok("");
  if (tip.isErr()) return tip;
  const [tipId, immutableValue] = tip.value.trim().split("\t");
  if (
    abandon &&
    (tipId === undefined ||
      (immutableValue !== "true" && immutableValue !== "false"))
  )
    return refuse(`cannot determine whether ${name}@ is immutable`);
  let immutable = immutableValue === "true";
  const forgot = await jjOut(
    ["workspace", "forget", name],
    repo.backing,
    false,
  );
  if (forgot.isErr()) return forgot;
  if (abandon && !immutable && tipId !== undefined) {
    const abandoned = await jjOut(["abandon", tipId], repo.backing, false);
    if (abandoned.isErr() && !abandoned.error.message.includes("immutable"))
      return abandoned;
    immutable = abandoned.isErr();
  }
  const buried = await bury(graveyard, dir, burialTip.value.trim());
  if (buried.isErr()) return buried;
  const mise = await onPathAsync(dir, async () =>
    untrackMiseWorkspace(dir, repo.backing),
  );
  return mise.isOk()
    ? Result.ok(immutable)
    : refuse(`mise cleanup ${dir}: ${mise.error.message}`);
}

async function rollbackFailedAdd(
  repo: Repo,
  graveyard: Graveyard,
  name: string,
  dir: string,
  failure: string,
): Promise<Result<void, WorkspaceError>> {
  // The name and path were absent under this lock before jj started. jj can
  // register the workspace before checkout fails, so inspect both effects.
  const after = await workspaceNames(repo);
  if (after.isErr())
    return refuse(`${failure}; rollback: ${after.error.message}`);
  if (after.value.includes(name)) {
    const forgot = await exec(
      ["jj", "--no-pager", "--color=never", "workspace", "forget", name],
      repo.backing,
    );
    if (forgot.isErr() || forgot.value.code !== 0)
      return refuse(
        `${failure}; rollback forget failed: ${forgot.isOk() ? forgot.value.err.trim() : forgot.error.message}`,
      );
  }
  if (existsSync(dir)) {
    const buried = await exec(["rip", dir], repo.wsRoot, {
      GRAVEYARD: graveyard.path,
      RIP_GRAVEYARD: graveyard.path,
    });
    if (buried.isErr() || buried.value.code !== 0)
      return refuse(
        `${failure}; rollback rip failed: ${buried.isOk() ? buried.value.err.trim() : buried.error.message}`,
      );
  }
  return Result.ok(undefined);
}

/** Forget and atomically detach the checkout while the store lock is held. */
export async function add(
  options: AddOptions,
): Promise<Result<AddResult, WorkspaceError>> {
  enterStep("validate workspace and read configuration");
  const slug = validateSlug(options.slug, "agx ws add");
  if (slug.isErr()) return slug;
  const name = `ws_${slug.value}`;
  const repo = resolveRepo(options.repo);
  if (repo.isErr()) return repo;
  const cfg = await readConfig(repo.value);
  if (cfg.isErr()) return cfg;
  reportReadyPlan(cfg.value);
  const pre = common(repo.value);
  if (pre.isErr()) return pre;
  const graveyard = await checkGraveyard();
  if (graveyard.isErr()) return graveyard;
  const dir = join(repo.value.wsRoot, name);
  if (options.rev !== undefined) {
    const rev = await jjOut(
      ["log", "--no-graph", "-r", options.rev, "-T", 'commit_id ++ "\\n"'],
      repo.value.backing,
      true,
    );
    if (rev.isErr())
      return refuse(`--rev ${options.rev}: ${rev.error.message}`);
    if (rev.value.split("\n").filter(Boolean).length !== 1)
      return refuse(`--rev ${options.rev} must name exactly one commit`);
  }
  enterStep("acquire workspace store lock");
  const result = await withLock<AddResult>(
    repo.value,
    `agx ws add ${options.slug}`,
    async () => {
      enterStep("check workspace registration");
      const names = await workspaceNames(repo.value);
      if (names.isErr()) return names;
      const present = existsSync(dir);
      if (present) {
        if (options.reuse === true && names.value.includes(name)) {
          const recorded = await recordWorkspace(repo.value.backing, dir);
          return recorded.isOk()
            ? Result.ok({
                workspace: dir,
                policy_source: cfg.value.policySource,
              })
            : recorded;
        }
        return refuse(`${dir} already exists`);
      }
      if (names.value.includes(name))
        return refuse(`jj workspace ${name} is already registered`);
      const source = jjWorkspace(options.repo);
      if (source.isErr()) return source;
      enterStep("refresh source workspace");
      for (const root of new Set([source.value.root, repo.value.backing])) {
        const current = await updateStale(root);
        if (current.isErr()) return current;
      }
      let selectedRev = options.rev;
      let base: AddBaseReceipt | undefined;
      if (selectedRev === undefined) {
        const selected = await resolveAddBase(
          repo.value,
          cfg.value.trunk,
          options.noFetch === true,
        );
        if (selected.isErr()) return selected;
        selectedRev = selected.value.rev;
        base = selected.value.receipt;
      }
      if (selectedRev !== undefined && base === undefined) {
        const baseIds = await jjOut(
          [
            "log",
            "--no-graph",
            "-r",
            selectedRev,
            "-T",
            'change_id ++ "\\t" ++ commit_id',
          ],
          repo.value.backing,
          true,
        );
        if (baseIds.isErr()) return baseIds;
        const [change_id, commit_id] = baseIds.value.trim().split("\t");
        if (change_id !== undefined && commit_id !== undefined)
          base = {
            change_id,
            commit_id,
            ref: selectedRev,
            fetch_succeeded: null,
            fetch: "explicit --rev",
          };
      }
      enterStep("create workspace");
      await mkdir(repo.value.wsRoot, { recursive: true });
      const made = await jjOut(
        [
          "workspace",
          "add",
          "--name",
          name,
          ...(selectedRev === undefined ? [] : ["-r", selectedRev]),
          dir,
        ],
        repo.value.backing,
        false,
      );
      if (made.isErr()) {
        const rollback = await rollbackFailedAdd(
          repo.value,
          graveyard.value,
          name,
          dir,
          made.error.message,
        );
        return rollback.isOk() ? made : rollback;
      }
      // Record immediately: failed readiness may retain the new workspace.
      const recorded = await recordWorkspace(repo.value.backing, dir);
      if (recorded.isErr()) return recorded;
      const ready = await readyWorkspace(dir, cfg.value, options.json === true);
      if (ready.isErr()) {
        enterStep("roll back workspace readiness failure");
        const undone = await forgetAndBury(
          repo.value,
          graveyard.value,
          name,
          dir,
        );
        const failure = `${ready.error.message}; ${
          undone.isOk()
            ? "the new workspace was removed"
            : `rollback also failed: ${undone.error.message} (remove ${dir} by hand)`
        }`;
        return Result.err(
          new StepFailed({
            message: failure,
            code: StepFailed.is(ready.error) ? ready.error.code : 1,
          }),
        );
      }
      enterStep("release workspace store lock");
      return Result.ok({
        workspace: dir,
        policy_source: cfg.value.policySource,
        ...(base === undefined ? {} : { base }),
      });
    },
  );
  // Verdict inventory belongs to explicit gc, never the latency path of one creation.
  return result;
}

/** Repair only the named workspace: no readiness commands or sparse changes. */
export async function refresh(options: {
  slug: string;
  repo: string;
}): Promise<Result<string, WorkspaceError>> {
  const name = legacyWorkspaceName(options.slug);
  if (name.isErr()) return name;
  const repo = resolveRepo(options.repo);
  if (repo.isErr()) return repo;
  const config = await readConfig(repo.value);
  if (config.isErr()) return config;
  const pre = common(repo.value);
  if (pre.isErr()) return pre;
  const dir = join(repo.value.wsRoot, name.value);
  return withLock<string>(
    repo.value,
    `agx ws refresh ${options.slug}`,
    async () => {
      const owner = jjWorkspace(dir);
      if (owner.isErr()) return owner;
      if (
        owner.value.root !== dir ||
        owner.value.backingRoot !== repo.value.backing
      )
        return refuse(`${dir} is not a jj workspace of ${repo.value.backing}`);
      const names = await workspaceNames(repo.value);
      if (names.isErr()) return names;
      if (!names.value.includes(name.value))
        return refuse(`${name.value} is not a registered jj workspace`);
      const current = await updateStale(dir);
      return current.isOk() ? Result.ok(dir) : current;
    },
  );
}

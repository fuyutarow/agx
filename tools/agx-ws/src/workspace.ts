// Run-workspace lifecycle: add, rm, store. Repository policy comes from shared agx.toml config.
// Store locks and foreground waiter markers are transient and removed on completion.
import { Result } from "better-result";
import {
  onPath,
  onPathAsync,
  parseInstant,
  type PathError,
  PathMissing,
} from "@agx/shared/system.ts";
import { refuse, type WorkspaceError } from "#src/errors.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  lstatSync,
  constants,
  existsSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeSync,
} from "node:fs";
import {
  readFile,
  realpath,
  rename,
  writeFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  stat,
  cp,
  mkdtemp,
  symlink as createSymlink,
  chmod,
} from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { listAgxRepos } from "@agx/shared/agx-config.ts";
import { resolveAgxBinary } from "@agx/shared/path-dispatch.ts";
import { pidAlive } from "@agx/shared/dir-lock.ts";
import { stateDir } from "#src/state-dir.ts";
import { xdgStateHome } from "@agx/shared/state-dir.ts";
import { jsonOf, jsonText, z } from "@agx/shared/zod.ts";
import { jjWorkspace, refLocks } from "#src/jj-workspace.ts";
import { withWorkspaceLock } from "#src/lock.ts";
import { runStep } from "#src/subprocess.ts";
import {
  CONFIG_FILE,
  readConfig,
  trunkSettingHint,
  type Config,
  type Repo,
} from "#src/config.ts";

for (const retired of ["AGX_DOCTOR_HOME", "AGX_DOCTOR_WORKSPACE"]) {
  if (process.env[retired] !== undefined) {
    process.stderr.write(`agx-ws: ${retired} is retired; unset it\n`);
    process.exit(2);
  }
}

type MissingWorkspaceForget = {
  name: string;
  dir: string;
  commit: string;
  trunk: string | null;
  owner?: "land";
  rm?: true;
  storedIn?: undefined;
};
/** For each name the commit that holds every file of its folder; agx ws store has compared them. */
type StoredWorkspaceForget = { storedIn: ReadonlyMap<string, string> };

/** jj string literals allow raw UTF-8; only backslashes and double quotes need escaping. */
export const rootFileFileset = (path: string): string =>
  `root-file:"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

// Lookup accepts historical names so refresh/rm still work after the creation rule changes.
const LEGACY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const TERMINAL_STATES = new Set(["ended", "orphaned"]);

export type Ran = { code: number; out: string; err: string };

export async function exec(
  cmd: string[],
  cwd: string,
  env?: Record<string, string>,
  timeoutMs?: number,
): Promise<Result<Ran, WorkspaceError>> {
  const ran = await runStep(cmd, cwd, {
    env: { ...env },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return ran.isOk()
    ? Result.ok({ ...ran.value, out: ran.value.out.toString() })
    : ran;
}

/** Every jj invocation has a named deadline, including reads after workspace creation. */
export async function jjOut(
  args: string[],
  cwd: string,
  readonly: boolean,
  missingWorkspace?: MissingWorkspaceForget | StoredWorkspaceForget,
): Promise<Result<string, WorkspaceError>> {
  // All forget callers, including readiness rollback, cross this boundary.
  if (
    args[0] === "workspace" &&
    args[1] === "forget" &&
    missingWorkspace?.storedIn !== undefined
  ) {
    const unmoved = await storedStill(
      cwd,
      args.slice(2),
      missingWorkspace.storedIn,
    );
    if (unmoved.isErr()) return unmoved;
  } else if (args[0] === "workspace" && args[1] === "forget") {
    const name = args[2];
    if (name === undefined || args.length > 3)
      return refuse("workspace forget requires one name");
    const repo = resolveRepo(cwd);
    if (repo.isErr()) return repo;
    const root = await jjOut(["workspace", "root", "--name", name], cwd, true);
    const allowed = await guardWorkspaceForget(
      repo.value,
      cwd,
      name,
      root,
      missingWorkspace?.storedIn === undefined ? missingWorkspace : undefined,
    );
    if (allowed.isErr()) return allowed;
  }
  const ran = await exec(
    [
      "jj",
      "--no-pager",
      "--color=never",
      ...(readonly ? ["--ignore-working-copy"] : []),
      ...args,
    ],
    cwd,
  );
  if (ran.isErr()) return refuse(`jj ${args.join(" ")}: ${ran.error.message}`);
  return ran.value.code === 0
    ? Result.ok(ran.value.out)
    : refuse(
        `jj ${args.join(" ")} failed (exit ${ran.value.code}): ${ran.value.err.trim()}`,
      );
}

/** Inside a jj or git store of the workspace itself; the slash at the end of a nested repository is not one. */
const isStore = (path: string): boolean =>
  path.split("/").some((part) => part === ".jj" || part === ".git");

const isStale = (error: WorkspaceError): boolean =>
  error.message.includes("working copy is stale");

/** The files of a folder that Git does not ignore, and those that `commit` tracks, with the ids of their contents. */
async function folderObjects(
  dir: string,
  commit: string,
): Promise<Result<Map<string, string>, WorkspaceError>> {
  const tracked = await filesOfCommit(dir, commit);
  if (tracked.isErr()) return tracked;
  const listed = await listedByGit(dir, ["--exclude-standard"], [], 60_000);
  if (listed.isErr()) return listed;
  const objects = new Map<string, string>();
  const ordinary: string[] = [];
  for (const path of new Set([...listed.value, ...tracked.value.keys()])) {
    const target = join(dir, path);
    const info = onPath(target, () => lstatSync(target));
    if (info.isErr() || isStore(path)) continue;
    if (info.value.isFile()) ordinary.push(path);
    if (!info.value.isSymbolicLink()) continue;
    const link = Buffer.from(readlinkSync(target));
    objects.set(
      path,
      createHash("sha1")
        .update(`blob ${link.length}\0`)
        .update(link)
        .digest("hex"),
    );
  }
  const hashes = await hashesOf(dir, ordinary);
  if (hashes.isErr()) return hashes;
  for (const [index, path] of ordinary.entries())
    objects.set(path, hashes.value[index] ?? "");
  return Result.ok(objects);
}

/** How far back a version's history is searched for the commit that recorded the folder: jj writes at most a rebase after it. */
const RECORDED_WITHIN = 10;

type Version = { commit: string; conflict: boolean; lacking: string[] };

/** The files that left the folder and that no commit in the history of this version holds as they were. */
async function lackingIn(
  dir: string,
  commit: string,
  left: [string, string][],
): Promise<Result<string[], WorkspaceError>> {
  const history = await jjOut(
    [
      "evolog",
      "--no-graph",
      "-r",
      commit,
      "-n",
      String(RECORDED_WITHIN),
      "-T",
      'commit.commit_id() ++ "\\n"',
    ],
    dir,
    true,
  );
  if (history.isErr()) return history;
  let fewest = left.map(([path]) => path);
  for (const recorded of history.value.split("\n").filter(Boolean)) {
    const files = await filesOfCommit(dir, recorded);
    if (files.isErr()) return files;
    const lacking = left
      .filter(([path, object]) => files.value.get(path)?.object !== object)
      .map(([path]) => path);
    if (lacking.length < fewest.length) fewest = lacking;
    if (fewest.length === 0) break;
  }
  return Result.ok(fewest);
}

/**
 * jj update-stale records the folder in a commit and then shows the workspace's commit as others left it. When that one does
 * not come from the recorded commit (it was rebased, its parent was rewritten, or it was abandoned elsewhere) the files leave
 * the folder. This goes back to the version that does come from it, whose own changes are those of the folder.
 */
async function keepFolderVersion(
  dir: string,
  before: Map<string, string>,
  operation: string,
): Promise<Result<void, WorkspaceError>> {
  const listed = async (revset: string) =>
    jjOut(
      [
        "log",
        "--no-graph",
        "-r",
        revset,
        "-T",
        'commit_id ++ "\\t" ++ conflict ++ "\\t" ++ change_id ++ "\\n"',
      ],
      dir,
      true,
    );
  const current = await listed("@");
  if (current.isErr()) return current;
  const [shown = "", , change = ""] = current.value.trim().split("\t");
  const now = await folderObjects(dir, shown);
  if (now.isErr()) return now;
  const left = [...before].filter(
    ([path, object]) => now.value.get(path) !== object,
  );
  if (left.length === 0) return Result.ok(undefined);
  const others = await listed(
    `(change_id(${change}) | (all() ~ at_operation(${operation}, all()))) ~ @`,
  );
  if (others.isErr()) return others;
  let best: Version | undefined;
  for (const row of [current.value.trim(), ...others.value.split("\n")]) {
    const [commit = "", conflict] = row.split("\t");
    if (commit === "" || best?.lacking.length === 0) continue;
    const lacking = await lackingIn(dir, commit, left);
    if (lacking.isErr()) return lacking;
    if (best === undefined || lacking.value.length < best.lacking.length)
      best = { commit, conflict: conflict === "true", lacking: lacking.value };
  }
  if (best === undefined) return refuse(`cannot read the commit of ${dir}`);
  if (best.commit !== shown) {
    const edited = await jjOut(["edit", best.commit], dir, false);
    if (edited.isErr()) return edited;
    writeSync(
      2,
      `ws: ${dir}: its commit was also rewritten elsewhere (${shown.slice(0, 12)}); the folder stays at ${best.commit.slice(0, 12)}, which has the changes made in it\n`,
    );
  }
  if (best.lacking.length > 0)
    return refuse(
      `${best.lacking.length} files of the folder are in no version of its commit (${best.lacking.slice(0, 5).join(", ")}); the folder is at ${best.commit.slice(0, 12)}, the closest one; look for them with jj op log`,
    );
  return best.conflict && best.commit !== shown
    ? refuse(
        `the changes made in the folder conflict with its rewritten parent; resolve them in the folder, which is at ${best.commit.slice(0, 12)}`,
      )
    : Result.ok(undefined);
}

/** Let jj diagnose staleness; unrelated status failures must never trigger a repair. */
export async function updateStale(
  dir: string,
  preserveUntracked = false,
): Promise<Result<void, WorkspaceError>> {
  const flags = preserveUntracked
    ? ["--config", 'snapshot.auto-track="none()"']
    : [];
  const status = await jjOut([...flags, "status"], dir, false);
  if (status.isOk()) return Result.ok(undefined);
  if (!isStale(status.error)) return status;
  const before = await folderObjects(dir, "@");
  if (before.isErr()) return before;
  const operation = await jjOut(
    ["op", "log", "--no-graph", "-n", "1", "-T", "id"],
    dir,
    true,
  );
  if (operation.isErr()) return operation;
  const updated = await jjOut(
    [...flags, "workspace", "update-stale"],
    dir,
    false,
  );
  return updated.isOk()
    ? keepFolderVersion(dir, before.value, operation.value.trim())
    : updated;
}

export function resolveRepo(path: string): Result<Repo, WorkspaceError> {
  const found = jjWorkspace(path);
  if (found.isErr()) return refuse(found.error.message);
  const backing = found.value.backingRoot;
  const name = basename(backing);
  const parent = dirname(backing);
  return Result.ok({
    backing,
    name,
    parent,
    wsRoot: join(parent, `${name}.ws`),
  });
}

export function legacyWorkspaceName(
  slug: string,
): Result<string, WorkspaceError> {
  return LEGACY_NAME.test(slug)
    ? Result.ok(`ws_${slug}`)
    : refuse(`invalid slug '${slug}': use letters, digits, '_' and '-'`);
}

/** Filesystem type of the nearest existing ancestor; preserve named step failures. */
export async function fsType(
  path: string,
  runCommand: typeof exec = exec,
): Promise<Result<string, WorkspaceError>> {
  let probe = path;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const forms = [
    ["-f", "-c", "%T", probe], // GNU stat
    ["-f", "%T", probe], // BSD stat
  ];
  const failures: string[] = [];
  for (const args of forms) {
    const ran = await runCommand(["stat", ...args], probe);
    if (ran.isOk() && ran.value.code === 0)
      return Result.ok(ran.value.out.trim());
    failures.push(
      ran.isOk()
        ? `stat ${args.join(" ")} failed (exit ${ran.value.code}): ${ran.value.err.trim()}`
        : `stat ${args.join(" ")} failed: ${ran.error.message}`,
    );
  }
  return refuse(failures.join("; "));
}

export type Graveyard = { path: string };

/** rip's graveyard, refused when RAM-backed: a buried workspace there vanishes on reboot. */
export async function checkGraveyard(): Promise<
  Result<Graveyard, WorkspaceError>
> {
  const env = process.env;
  const data = env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
  const path =
    env["RIP_GRAVEYARD"] ?? env["GRAVEYARD"] ?? join(data, "graveyard");
  const type = await fsType(path);
  if (type.isErr()) return type;
  if (type.value === "tmpfs" || type.value === "ramfs")
    return refuse(
      `graveyard ${path} is on ${type.value} (RAM-backed); set RIP_GRAVEYARD to a disk path`,
    );
  return Result.ok({ path });
}

function miseStateDir(): string {
  const configured = process.env["MISE_STATE_DIR"];
  if (configured !== undefined && configured !== "") return resolve(configured);
  return join(xdgStateHome(), "mise");
}

/** Whether each workspace is still at the commit that its folder was compared with. */
async function storedStill(
  cwd: string,
  names: string[],
  storedIn: ReadonlyMap<string, string>,
): Promise<Result<void, WorkspaceError>> {
  if (names.length === 0) return refuse("workspace forget requires a name");
  const listed = await jjOut(
    ["workspace", "list", "-T", 'name ++ "\\t" ++ target.commit_id() ++ "\\n"'],
    cwd,
    true,
  );
  if (listed.isErr()) return listed;
  const now = new Map(
    listed.value
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name = "", commit = ""] = line.split("\t");
        return [name, commit];
      }),
  );
  const moved = names.filter(
    (name) =>
      storedIn.get(name) === undefined || storedIn.get(name) !== now.get(name),
  );
  return moved.length === 0
    ? Result.ok(undefined)
    : refuse(
        `the workspace moved on after its content was stored: ${moved.join(", ")}`,
      );
}

async function guardWorkspaceForget(
  repo: Repo,
  cwd: string,
  name: string,
  root: Result<string, WorkspaceError>,
  missing?: MissingWorkspaceForget,
): Promise<Result<void, WorkspaceError>> {
  if (missing === undefined) {
    if (root.isErr()) return root;
    return removalGuard(repo, resolve(cwd, root.value.trim()));
  }
  if (missing.name !== name)
    return refuse("missing workspace proof does not match forget target");
  if (
    root.isOk() &&
    realOr(resolve(cwd, root.value.trim())) !== realOr(missing.dir)
  )
    return refuse("workspace registration changed before forgetting");
  return verifyMissingWorkspaceForget(repo, missing);
}

function pathIsInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

async function symlinksWithin(
  directory: string,
  root: string,
): Promise<string[]> {
  const entries = existsSync(directory) ? await readdir(directory) : [];
  const matching = await Promise.all(
    entries.map(async (entry) => {
      const link = join(directory, entry);
      if (!(await lstat(link)).isSymbolicLink()) return null;
      const target = resolve(dirname(link), await readlink(link));
      return pathIsInside(root, target) ? link : null;
    }),
  );
  return matching.filter((link) => link !== null);
}

/** Remove only mise state links that point into the workspace being buried. */
export async function untrackMiseWorkspace(
  dir: string,
  cwd: string,
): Promise<void> {
  const root = resolve(dir);
  const state = miseStateDir();
  const trusted = join(state, "trusted-configs");
  const mise = Bun.which("mise");
  if (mise === null)
    writeSync(
      2,
      "ws: mise command cleanup skipped (mise not on PATH); removing matching state links directly\n",
    );
  for (const link of await symlinksWithin(trusted, root)) {
    const target = resolve(dirname(link), await readlink(link));
    // mise has used both config-file and parent-directory trust targets. Passing
    // a config path lets mise own removal; the fallback remains workspace-scoped.
    const config = basename(target).endsWith(".toml")
      ? target
      : join(target, "mise.toml");
    if (mise !== null) await exec(["mise", "untrust", config], cwd);
  }
  for (const kind of ["tracked-configs", "trusted-configs"]) {
    const directory = join(state, kind);
    for (const link of await symlinksWithin(directory, root)) await rm(link);
  }
}

/** Preconditions common to every verb: checked before any work, each failure names its repair. */
export function common(
  repo: Repo,
  readonly = false,
): Result<void, WorkspaceError> {
  if (Bun.which("jj") === null)
    return refuse("jj is not on PATH: mise run install:tools");
  if (!readonly) {
    const writable = onPath(repo.parent, () => {
      accessSync(repo.parent, constants.W_OK);
    });
    if (writable.isErr())
      return refuse(
        `${repo.parent} is not writable: the store lock and ${repo.name}.ws live there`,
      );
  }
  const locks = refLocks({
    root: repo.backing,
    repo: join(repo.backing, ".jj", "repo"),
    backingRoot: repo.backing,
  });
  if (locks.isErr()) return refuse(locks.error.message);
  return locks.value.length > 0
    ? refuse(
        `Git ref locks present (another process may be writing): ${locks.value.join(", ")}; they are never removed here`,
      )
    : Result.ok(undefined);
}

export async function withLock<T>(
  repo: Repo,
  what: string,
  fn: () => Promise<Result<T, WorkspaceError>>,
  skipBusy?: (reason: string) => Result<T, WorkspaceError>,
): Promise<Result<T, WorkspaceError>> {
  return withWorkspaceLock(
    join(repo.parent, `${repo.name}.ws.lock`),
    what,
    fn,
    skipBusy,
  );
}

export async function workspaceNames(
  repo: Repo,
): Promise<Result<string[], WorkspaceError>> {
  const out = await jjOut(
    ["workspace", "list", "-T", 'name ++ "\\n"'],
    repo.backing,
    true,
  );
  return out.isOk() ? Result.ok(out.value.split("\n").filter(Boolean)) : out;
}

/** Non-empty changes reachable from tip but neither trunk nor a remote bookmark. */
async function unlandedFrom(
  cwd: string,
  tip: string,
  trunk: string,
  readonly: boolean,
): Promise<Result<string[], WorkspaceError>> {
  const out = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `(::(${tip}) ~ ::((${trunk}) | remote_bookmarks())) ~ empty()`,
      "-T",
      'commit_id.short(12) ++ " " ++ description.first_line() ++ "\\n"',
    ],
    cwd,
    readonly,
  );
  return out.isOk() ? Result.ok(out.value.split("\n").filter(Boolean)) : out;
}

async function pushedBookmarks(
  cwd: string,
  tip: string,
  trunk: string,
): Promise<Result<string[], WorkspaceError>> {
  const out = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `remote_bookmarks() & ::((${tip}) ~ ::(${trunk}))`,
      "-T",
      'remote_bookmarks ++ "\\n"',
    ],
    cwd,
    true,
  );
  if (out.isErr()) return out;
  return Result.ok(
    [...new Set(out.value.split("\n").filter(Boolean))].toSorted(),
  );
}

/**
 * The unlanded changes of a workspace. In the workspace directory jj snapshots its working copy
 * first, so uncommitted edits count. `endCommits` are run-end commit ids recorded by agx.
 * A revset that cannot be evaluated is an error, never "nothing unlanded".
 */
export async function unlanded(
  repo: Repo,
  cfg: Config,
  dir: string,
  name: string,
  endCommits: string[],
  registeredOnly = false,
): Promise<Result<string[], WorkspaceError>> {
  const landing = await landingTrunk(repo, cfg);
  if (landing.isErr()) return landing;
  const trunkRev = landing.value.commit ?? cfg.trunk;
  const here =
    existsSync(dir) && !registeredOnly
      ? await unlandedFrom(dir, "@", trunkRev, false)
      : await unlandedFrom(repo.backing, `${name}@`, trunkRev, true);
  // A registered workspace's working-copy view can be unavailable from its own
  // directory (for example, an old layout or a damaged working-copy pointer).
  // In that case, try the registered workspace commit from the backing checkout
  // before reporting an unknown result.
  const retried = here.isErr() && existsSync(dir) && !registeredOnly;
  const resolved = retried
    ? await unlandedFrom(repo.backing, `${name}@`, trunkRev, true)
    : here;
  if (resolved.isErr())
    return refuse(`cannot judge ${dir}: ${resolved.error.message}`);
  if (retried) {
    const differences = await trackedDiskDifferences(repo, cfg, dir);
    if (differences.isErr()) return differences;
    if (differences.value.length > 0)
      return refuse(
        `cannot judge ${dir}: disk files differ from ${cfg.trunk}: ${differences.value.join(", ")}`,
      );
  }
  const found = [...resolved.value];
  for (const id of endCommits) {
    const past = await unlandedFrom(repo.backing, id, trunkRev, true);
    if (past.isErr())
      return refuse(
        `cannot judge run-end commit ${id} of ${dir}: ${past.error.message}`,
      );
    found.push(...past.value.filter((line) => !found.includes(line)));
  }
  if (found.length === 0 || endCommits.length > 0) return Result.ok(found);
  if (landing.value.commit === null) return Result.ok(found);
  const tipRepo =
    registeredOnly || retried || !existsSync(dir) ? repo.backing : dir;
  const tipRevision = tipRepo === repo.backing ? `${name}@` : "@";
  const tip = await jjOut(
    ["log", "--no-graph", "-r", tipRevision, "-T", "commit_id"],
    tipRepo,
    tipRepo === repo.backing,
  );
  if (tip.isErr()) return refuse(`cannot judge ${dir}: ${tip.error.message}`);
  const content = await outstanding(
    repo,
    tip.value.trim(),
    landing.value.commit,
  );
  if (content.isErr())
    return refuse(`cannot compare ${dir} with trunk: ${content.error.message}`);
  if (content.value.differing.length === 0) return Result.ok([]);
  return Result.ok(found);
}

export type WorkingProcess = { pid: number; cwd: string };

/** Linux: every process with the directory it works in; a process may work in a folder with no agx record. */
export function workingProcesses(): WorkingProcess[] {
  if (!existsSync("/proc/self/cwd")) return [];
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/u.test(entry))
    .flatMap((entry) => {
      const cwd = onPath(`/proc/${entry}/cwd`, () =>
        readlinkSync(`/proc/${entry}/cwd`),
      );
      return cwd.isOk() ? [{ pid: Number(entry), cwd: cwd.value }] : [];
    });
}

export function busy(
  dir: string,
  processes = workingProcesses(),
): string | undefined {
  const pids = processes
    .filter(({ cwd }) => cwd === dir || cwd.startsWith(dir + sep))
    .map(({ pid }) => pid);
  return pids.length === 0
    ? undefined
    : `processes are working inside ${dir} (pid ${pids.join(", ")})`;
}

/** Recognize local metadata/revision loss without relabeling conflicts or ordinary query errors. */
function brokenWorkspaceReason(error: WorkspaceError): string | undefined {
  const reason = error.message;
  if (reason.includes("is not a valid local jj workspace")) return reason;
  if (PathMissing.is(error)) return reason;
  return /no working copy|working copy (?:commit|revision).*(?:missing|not found|does not exist)|(?:revision|commit).*(?:doesn't exist|does not exist|not found|unknown)|failed to read checkout state|failed to decode protobuf message/iu.test(
    reason,
  )
    ? reason
    : undefined;
}

type TombstonedWorkspace = { tombstone: string; immutable: boolean };

export async function forgetAndTombstone(
  repo: Repo,
  name: string,
  dir: string,
  { abandon = false }: { abandon?: boolean } = {},
): Promise<Result<TombstonedWorkspace, WorkspaceError>> {
  if (Bun.which("rip") === null)
    return refuse("rip is not on PATH: mise run install:tools");
  const tip = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `${name}@`,
      "-T",
      abandon ? 'commit_id ++ "\\t" ++ immutable' : "commit_id",
    ],
    repo.backing,
    true,
  );
  if (tip.isErr()) return tip;
  const [tipId, immutableValue] = tip.value.trim().split("\t");
  if (
    abandon &&
    (tipId === undefined ||
      (immutableValue !== "true" && immutableValue !== "false"))
  )
    return refuse(`cannot determine whether ${name}@ is immutable`);
  let immutable = immutableValue === "true";
  const mise = await onPathAsync(dir, async () =>
    untrackMiseWorkspace(dir, repo.backing),
  );
  if (mise.isErr()) return refuse(`mise cleanup ${dir}: ${mise.error.message}`);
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
  const moved = await moveToTombstone(name, dir);
  return moved.isOk()
    ? Result.ok({ tombstone: moved.value, immutable })
    : moved;
}

/** The folder of a forgotten workspace leaves its place at once; deleteTombstone buries it without the store lock. */
export async function moveToTombstone(
  name: string,
  dir: string,
): Promise<Result<string, WorkspaceError>> {
  const tombstone = join(
    dirname(dir),
    `.agx-ws-tombstone-${crypto.randomUUID()}`,
  );
  const moved = await onPathAsync(dir, async () => rename(dir, tombstone));
  return moved.isOk()
    ? Result.ok(tombstone)
    : refuse(
        `workspace ${name} was forgotten but could not be tombstoned: ${moved.error.message}`,
      );
}

/** The checkout leaves under another name; the printed line is what leads back to it while the graveyard keeps it. */
export async function deleteTombstone(
  graveyard: Graveyard,
  tombstone: string,
  dir: string,
): Promise<Result<void, WorkspaceError>> {
  if (Bun.which("rip") === null)
    return refuse("rip is not on PATH: mise run install:tools");
  const ran = await exec(["rip", tombstone], dirname(tombstone), {
    GRAVEYARD: graveyard.path,
    RIP_GRAVEYARD: graveyard.path,
  });
  if (ran.isErr()) return refuse(`rip ${tombstone}: ${ran.error.message}`);
  if (ran.value.code !== 0)
    return refuse(`rip ${tombstone} failed: ${ran.value.err.trim()}`);
  process.stderr.write(
    `ws: buried ${JSON.stringify(dir)} at ${JSON.stringify(join(graveyard.path, tombstone))}\n`,
  );
  return Result.ok(undefined);
}

const LandRecord = z.object({
  workspace: z.string(),
  change: z.string(),
  workspaceCommit: z.string(),
  landedCommit: z.string(),
  time: z.string(),
});

function landRecordPath(repo: Repo, dir: string): string {
  const key = createHash("sha256")
    .update(repo.backing + "\0" + dir)
    .digest("hex");
  return join(stateDir(), "ws-landed", key + ".json");
}

async function reachableFromTrunk(
  repo: Repo,
  commit: string,
  trunk: string,
): Promise<Result<boolean, WorkspaceError>> {
  const found = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `${commit} & ::(${trunk})`,
      "-T",
      'commit_id ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  return found.isOk() ? Result.ok(found.value.trim() === commit) : found;
}

export async function recordLanded(options: {
  slug: string;
  commit: string;
  repo: string;
}): Promise<Result<string, WorkspaceError>> {
  const name = legacyWorkspaceName(options.slug);
  if (name.isErr()) return name;
  const repo = resolveRepo(options.repo);
  if (repo.isErr()) return repo;
  const cfg = await readConfig(repo.value);
  if (cfg.isErr()) return cfg;
  return withLock(repo.value, `agx ws landed ${options.slug}`, async () => {
    const dir = join(repo.value.wsRoot, name.value);
    const listed = await workspaces(repo.value);
    if (listed.isErr()) return listed;
    const ws = listed.value.find(
      (row) =>
        row.name === name.value &&
        row.rootMissing !== true &&
        realOr(row.dir) === realOr(dir),
    );
    if (ws === undefined || !existsSync(dir))
      return refuse(`cannot verify workspace ${name.value}`);
    const owner = jjWorkspace(dir);
    if (
      owner.isErr() ||
      owner.value.root !== realOr(dir) ||
      owner.value.backingRoot !== repo.value.backing
    )
      return refuse(`workspace unavailable or foreign: ${dir}`);
    const trunk = await landingTrunk(repo.value, cfg.value);
    if (trunk.isErr()) return trunk;
    if (trunk.value.commit === null)
      return refuse("cannot record landing without trunk");
    const resolved = await jjOut(
      ["log", "--no-graph", "-r", options.commit, "-T", 'commit_id ++ "\\n"'],
      repo.value.backing,
      true,
    );
    if (resolved.isErr()) return resolved;
    const ids = resolved.value.trim().split("\n").filter(Boolean);
    if (ids.length !== 1 || !/^[0-9a-f]+$/u.test(ids[0] ?? ""))
      return refuse("landing revision must resolve to one commit");
    const landedCommit = ids[0] ?? "";
    const reachable = await reachableFromTrunk(
      repo.value,
      landedCommit,
      trunk.value.commit,
    );
    if (reachable.isErr()) return reachable;
    if (!reachable.value)
      return refuse(`commit ${landedCommit} is not reachable from trunk`);
    const change = await jjOut(
      ["log", "--no-graph", "-r", ws.target, "-T", "change_id"],
      repo.value.backing,
      true,
    );
    if (change.isErr()) return change;
    const path = landRecordPath(repo.value, dir);
    const saved = await onPathAsync(path, async () => {
      await mkdir(dirname(path), { recursive: true });
      const temp = path + "." + randomUUID() + ".tmp";
      await writeFile(
        temp,
        JSON.stringify({
          workspace: realOr(dir),
          change: change.value.trim(),
          workspaceCommit: ws.target,
          landedCommit,
          time: Temporal.Now.instant().toString(),
        }),
        { mode: 0o600 },
      );
      await rename(temp, path);
    });
    return saved.isOk() ? Result.ok(path) : saved;
  });
}

async function matchingLandRecord(
  repo: Repo,
  ws: Workspace,
  trunk: string,
): Promise<{ path: string; commit: string } | undefined> {
  const path = landRecordPath(repo, ws.dir);
  const raw = await readFile(path, "utf8").catch(() => "");
  const parsed = jsonOf(LandRecord).safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.workspace !== realOr(ws.dir) ||
    parsed.data.workspaceCommit !== ws.target
  )
    return undefined;
  const change = await jjOut(
    ["log", "--no-graph", "-r", ws.target, "-T", "change_id"],
    repo.backing,
    true,
  );
  if (change.isErr() || change.value.trim() !== parsed.data.change)
    return undefined;
  const reachable = await reachableFromTrunk(
    repo,
    parsed.data.landedCommit,
    trunk,
  );
  return reachable.isOk() && reachable.value
    ? { path, commit: parsed.data.landedCommit }
    : undefined;
}

export async function remove(options: {
  slug: string;
  repo: string;
  discardBroken?: boolean;
}): Promise<Result<string, WorkspaceError>> {
  const name = legacyWorkspaceName(options.slug);
  if (name.isErr()) return name;
  const repo = resolveRepo(options.repo);
  if (repo.isErr()) return repo;
  const cfg = await readConfig(repo.value);
  if (cfg.isErr()) return cfg;
  const pre = common(repo.value);
  if (pre.isErr()) return pre;
  const graveyard = await checkGraveyard();
  if (graveyard.isErr()) return graveyard;
  const dir = join(repo.value.wsRoot, name.value);
  if (protectedWorkspace(repo.value, cfg.value, { name: name.value, dir }))
    return refuse(
      `${dir} is kept by [ws].keep in agx.toml or L2 repository config`,
    );
  const result = await withLock<string | TombstonedWorkspace>(
    repo.value,
    `agx ws rm ${options.slug}`,
    async () => {
      const names = await workspaceNames(repo.value);
      if (names.isErr()) return names;
      const registered = names.value.includes(name.value);
      if (!registered && !existsSync(dir))
        return refuse(
          `${name.value} is not registered and ${dir} does not exist`,
        );
      if (registered && !existsSync(dir)) {
        const work = await unlanded(
          repo.value,
          cfg.value,
          dir,
          name.value,
          [],
          true,
        );
        if (work.isErr()) return work;
        if (work.value.length > 0)
          return refuse(
            `${dir} has unlanded changes; land or abandon them first:\n${work.value.map((line) => `  ${line}`).join("\n")}`,
          );
      }
      if (!existsSync(dir)) {
        const listed = await workspaces(repo.value);
        if (listed.isErr()) return listed;
        const entry = listed.value.find(
          (workspace) => workspace.name === name.value,
        );
        if (entry?.commit === undefined || realOr(entry.dir) !== realOr(dir))
          return refuse("cannot verify missing workspace registration");
        const trunk = await trunkCommit(repo.value, cfg.value);
        if (trunk.isErr()) return trunk;
        const forgot = await jjOut(
          ["workspace", "forget", name.value],
          repo.value.backing,
          false,
          {
            name: name.value,
            dir,
            commit: entry.commit,
            trunk: trunk.value,
            rm: true,
          },
        );
        return forgot.isOk() ? Result.ok(dir) : forgot;
      }
      const occupied = busy(realOr(dir));
      if (occupied !== undefined) return refuse(occupied);
      const owner = jjWorkspace(dir);
      const brokenMetadata = owner.isOk()
        ? undefined
        : brokenWorkspaceReason(owner.error);
      if (brokenMetadata !== undefined) {
        const work = registered
          ? await unlanded(repo.value, cfg.value, dir, name.value, [], true)
          : Result.ok<string[]>([]);
        if (work.isErr()) return work;
        if (work.value.length > 0)
          return refuse(
            `${dir} has unlanded changes; land or abandon them first:\n${work.value.join("\n")}`,
          );
        const removed = await removeBrokenWorkspace(
          repo.value,
          cfg.value,
          graveyard.value,
          name.value,
          dir,
          registered,
          options.discardBroken === true,
        );
        return removed.isOk() ? Result.ok(dir) : removed;
      }
      if (
        owner.isOk() &&
        (owner.value.root !== realOr(dir) ||
          owner.value.backingRoot !== repo.value.backing)
      )
        return refuse(
          `${dir} is not a local workspace of ${repo.value.backing}`,
        );
      const localRevision = await jjOut(
        ["log", "--no-graph", "-r", "@", "-T", "commit_id"],
        dir,
        true,
      );
      if (localRevision.isErr() || !registered) {
        const recorded = registered
          ? await unlanded(repo.value, cfg.value, dir, name.value, [], true)
          : Result.ok<string[]>([]);
        if (recorded.isErr()) return recorded;
        if (recorded.value.length > 0)
          return refuse(
            `${dir} has unlanded changes; land or abandon them first:\n${recorded.value.join("\n")}`,
          );
        const work = await unlanded(repo.value, cfg.value, dir, name.value, []);
        if (
          work.isErr() &&
          !work.error.message.startsWith(`cannot judge ${dir}:`)
        )
          return work;
        if (work.isErr()) {
          const broken = await removeBrokenWorkspace(
            repo.value,
            cfg.value,
            graveyard.value,
            name.value,
            dir,
            registered,
            options.discardBroken === true,
          );
          return broken.isOk()
            ? Result.ok(dir)
            : refuse(`${broken.error.message}; ${work.error.message}`);
        }
        if (work.value.length > 0)
          return refuse(
            `${dir} has unlanded changes; land or abandon them first:\n${work.value.join("\n")}`,
          );
        if (!registered) return forgetAndTombstone(repo.value, name.value, dir);
      }
      const listed = await workspaces(repo.value);
      if (listed.isErr()) return listed;
      const current = listed.value.find(
        (workspace) => workspace.name === name.value,
      );
      if (current === undefined)
        return refuse(`cannot verify workspace registration: ${name.value}`);
      const records = await agxRecords(repo.value.backing);
      if (records.isErr()) return records;
      const removalCheck = await removalGuard(repo.value, dir, current.target);
      if (removalCheck.isErr()) return removalCheck;
      const trunk = await landingTrunk(repo.value, cfg.value);
      if (trunk.isErr()) return trunk;
      const graph = await commitGraph(repo.value, trunk.value.commit);
      if (graph.isErr()) return graph;
      const decision = await judgeRemoval(
        repo.value,
        cfg.value,
        current,
        records.value,
        graph.value,
        trunk.value.commit,
      );
      if (decision.collect) await reportIgnored(current, cfg.value);
      if (!decision.collect && decision.reason.startsWith("unlanded change ")) {
        const pending = unlandedWorkspaceChange(current, graph.value);
        return refuse(
          `${dir} has unlanded changes; land or abandon them first:\n${pending.changes.map((change) => `  ${change.change} ${change.description}`).join("\n")}`,
        );
      }
      if (!decision.collect && decision.reason.includes("inventory timed out:"))
        return refuse(
          `${dir}: nothing found unlanded; untracked-content check did not finish (${decision.reason}); retry ws rm`,
        );
      if (
        !decision.collect &&
        options.discardBroken === true &&
        /sparse or missing tracked file|failed to (?:read|check out).*object|error when reading object|entry too large to fit in memory/iu.test(
          decision.reason,
        )
      ) {
        const work = await unlanded(
          repo.value,
          cfg.value,
          dir,
          name.value,
          [],
          true,
        );
        const same = work.isOk()
          ? Result.ok(undefined)
          : await unreadableTreeMatchesTrunk(
              repo.value,
              cfg.value,
              name.value,
              work,
            );
        if (same.isErr()) return same;
        if (work.isOk() && work.value.length > 0)
          return refuse(
            `${dir} has unlanded changes: ${work.value.join(", ")}`,
          );
        const removed = await removeIncompleteCheckout(
          repo.value,
          cfg.value,
          graveyard.value,
          name.value,
          dir,
          decision.reason,
        );
        return removed.isOk() ? Result.ok(dir) : removed;
      }
      if (!decision.collect)
        return refuse(
          `${dir}: unlanded or protected content: ${decision.reason}`,
        );
      const done = await forgetAndTombstone(repo.value, name.value, dir);
      return done;
    },
  );
  if (result.isErr()) return result;
  if (typeof result.value === "string") return Result.ok(result.value);
  const tombstoned = await deleteTombstone(
    graveyard.value,
    result.value.tombstone,
    dir,
  );
  if (tombstoned.isErr())
    process.stderr.write(
      `ws: workspace removed; tombstone cleanup failed: ${tombstoned.error.message}\n`,
    );
  return Result.ok(dir);
}

async function unreadableTreeMatchesTrunk(
  repo: Repo,
  cfg: Config,
  name: string,
  failure: { error: WorkspaceError },
): Promise<Result<void, WorkspaceError>> {
  if (
    !/error when reading object|entry too large to fit in memory/iu.test(
      failure.error.message,
    )
  )
    return refuse(failure.error.message);
  const trunk = await trunkCommit(repo, cfg);
  if (trunk.isErr()) return trunk;
  if (trunk.value === null) return refuse(failure.error.message);
  const tree = async (revision: string) =>
    jjOut(
      [
        "file",
        "list",
        "-r",
        revision,
        "-T",
        'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
      ],
      repo.backing,
      true,
    );
  const [saved, baseline] = await Promise.all([
    tree(`${name}@`),
    tree(trunk.value),
  ]);
  if (saved.isErr() || baseline.isErr() || saved.value !== baseline.value)
    return refuse(failure.error.message);
  return Result.ok(undefined);
}

/** Only missing files may be discarded without a complete, readable patch. */
async function removeIncompleteCheckout(
  repo: Repo,
  cfg: Config,
  graveyard: Graveyard,
  name: string,
  dir: string,
  reason: string,
): Promise<Result<void, WorkspaceError>> {
  const trunk = await trunkCommit(repo, cfg);
  if (trunk.isErr()) return trunk;
  if (trunk.value === null)
    return refuse("cannot compare incomplete checkout without trunk");
  const files = await jjOut(
    [
      "file",
      "list",
      "-r",
      trunk.value,
      "-T",
      'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (files.isErr()) return files;
  const tracked = new Set<string>();
  let missing = 0;
  for (const line of files.value.split("\n").filter(Boolean)) {
    const [encoded, type, id] = line.split("\t");
    const path = jsonOf(z.string().min(1)).safeParse(encoded);
    if (
      !path.success ||
      id === undefined ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id)
    )
      return refuse(`cannot compare tracked entry: ${line}`);
    tracked.add(path.data);
    const disk = await readDiskFile(join(dir, path.data));
    if (disk.isErr()) return disk;
    if (disk.value === undefined) {
      missing++;
      continue;
    }
    const info = await lstat(join(dir, path.data));
    const hash = createHash(id.length === 40 ? "sha1" : "sha256")
      .update(`blob ${disk.value.content.length}\0`)
      .update(disk.value.content)
      .digest("hex");
    if (
      hash !== id ||
      disk.value.symlink !== (type === "symlink") ||
      (type === "executable") !==
        (!disk.value.symlink && (info.mode & 0o111) !== 0)
    )
      return refuse(`unsaved real edit: ${path.data}`);
  }
  if (missing === 0 && !/object|entry too large/iu.test(reason))
    return refuse(`cannot establish incomplete checkout: ${reason}`);
  const inventory = await untrackedContent(dir, [], 60_000, [], tracked);
  if (inventory.isErr()) return inventory;
  if (inventory.value.count > 0)
    return refuse(
      `unsaved untracked content: ${inventory.value.paths.join(", ")}`,
    );
  const guard = await removalGuard(repo, dir);
  if (guard.isErr()) return guard;
  const saved = await saveBrokenPatch(repo, cfg, name, dir);
  if (saved.isOk()) process.stderr.write(`ws: saved patch ${saved.value}\n`);
  else {
    const destination = join(stateDir(), "ws-rm");
    const note = await onPathAsync(destination, async () => {
      await mkdir(destination, { recursive: true });
      const path = join(
        destination,
        `${name}-${Temporal.Now.instant().toString().replaceAll(":", "-")}-${crypto.randomUUID()}.patch`,
      );
      await writeFile(
        path,
        `No complete diff could be computed. ${reason}\n${saved.error.message}\n`,
        { flag: "wx" },
      );
      return path;
    });
    if (note.isErr()) return note;
    process.stderr.write(`ws: saved patch note ${note.value}\n`);
  }
  const done = await forgetAndTombstone(repo, name, dir);
  if (done.isErr()) return done;
  return deleteTombstone(graveyard, done.value.tombstone, dir);
}

/** A broken checkout is removable only when every trunk-tracked path still matches on disk. */
async function trackedDiskDifferences(
  repo: Repo,
  cfg: Config,
  dir: string,
): Promise<Result<string[], WorkspaceError>> {
  const trunk = await trunkCommit(repo, cfg);
  if (trunk.isErr()) return trunk;
  if (trunk.value === null)
    return refuse("cannot compare broken workspace without trunk");
  const files = await jjOut(
    [
      "file",
      "list",
      "-r",
      trunk.value,
      "-T",
      'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (files.isErr()) return files;
  const paths: { path: string; type: string; id: string }[] = [];
  for (const line of files.value.split("\n").filter(Boolean)) {
    const [encoded, type, id] = line.split("\t");
    const parsed = jsonOf(z.string().min(1)).safeParse(encoded);
    if (!parsed.success)
      return refuse(`invalid tracked path from trunk: ${line}`);
    if (type === undefined || id === undefined)
      return refuse(`invalid trunk entry: ${line}`);
    paths.push({ path: parsed.data, type, id });
  }
  const differing: string[] = [];
  for (const { path, type, id } of paths) {
    const disk = await readDiskFile(join(dir, path));
    if (disk.isErr())
      return refuse(`cannot read tracked file ${path}: ${disk.error.message}`);
    if (disk.value === undefined) {
      differing.push(path);
      continue;
    }
    if (disk.value.symlink || type === "symlink") {
      const content = disk.value.content;
      const hash = createHash("sha1")
        .update(`blob ${content.length}\0`)
        .update(content)
        .digest("hex");
      differing.push(
        ...(disk.value.symlink && type === "symlink" && hash === id
          ? []
          : [path]),
      );
      continue;
    }
    const saved = await runStep(
      [
        "jj",
        "--no-pager",
        "--color=never",
        "--ignore-working-copy",
        "file",
        "show",
        "-r",
        trunk.value,
        "--",
        path,
      ],
      repo.backing,
    );
    if (saved.isErr())
      return refuse(`cannot read trunk file ${path}: ${saved.error.message}`);
    if (saved.value.code !== 0)
      return refuse(
        `cannot read trunk file ${path}: ${saved.value.err.trim()}`,
      );
    if (!disk.value.content.equals(saved.value.out)) differing.push(path);
  }
  return Result.ok(differing);
}

async function readDiskFile(
  path: string,
): Promise<
  Result<{ content: Buffer; symlink: boolean } | undefined, WorkspaceError>
> {
  const result = await onPathAsync(path, async () => {
    const info = await lstat(path);
    const symlink = info.isSymbolicLink();
    const content = symlink
      ? Buffer.from(await readlink(path))
      : await readFile(path);
    return { content, symlink };
  });
  if (result.isOk()) return Result.ok(result.value);
  return PathMissing.is(result.error)
    ? Result.ok(undefined)
    : refuse(result.error.message);
}

/** Materialize trunk and the disk tree separately so broken jj metadata is never read. */
async function saveBrokenPatch(
  repo: Repo,
  cfg: Config,
  name: string,
  dir: string,
): Promise<Result<string, WorkspaceError>> {
  const trunk = await trunkCommit(repo, cfg);
  if (trunk.isErr()) return trunk;
  if (trunk.value === null) return refuse("cannot save patch without trunk");
  const trunkId = trunk.value;
  const files = await jjOut(
    [
      "file",
      "list",
      "-r",
      trunk.value,
      "-T",
      'json(path) ++ "\\t" ++ file_type ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (files.isErr()) return files;
  const temp = await onPathAsync(join(tmpdir(), "agx-ws-patch-"), async () =>
    mkdtemp(join(tmpdir(), "agx-ws-patch-")),
  );
  if (temp.isErr())
    return refuse(`cannot save broken workspace patch: ${temp.error.message}`);
  const result = await buildBrokenPatch(
    repo,
    trunkId,
    files.value,
    name,
    dir,
    temp.value,
  );
  const cleanup = await onPathAsync(temp.value, async () =>
    rm(temp.value, { recursive: true, force: true }),
  );
  if (cleanup.isErr())
    return refuse(
      `cannot clean patch staging directory: ${cleanup.error.message}`,
    );
  return result.isOk()
    ? Result.ok(result.value)
    : refuse(`cannot save broken workspace patch: ${result.error.message}`);
}

async function buildBrokenPatch(
  repo: Repo,
  trunk: string,
  files: string,
  name: string,
  dir: string,
  temp: string,
): Promise<Result<string, WorkspaceError>> {
  const before = join(temp, "before");
  const after = join(temp, "after");
  const made = await onPathAsync(before, async () => mkdir(before));
  if (made.isErr()) return made;
  for (const line of files.split("\n").filter(Boolean)) {
    const saved = await materializeTrunkFile(repo, trunk, before, line);
    if (saved.isErr()) return saved;
  }
  const copied = await onPathAsync(dir, async () =>
    cp(dir, after, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (source) =>
        source !== join(dir, ".jj") && source !== join(dir, ".git"),
    }),
  );
  if (copied.isErr()) return copied;
  const diff = await runStep(
    ["git", "diff", "--no-index", "--binary", "--", "before", "after"],
    temp,
  );
  if (diff.isErr()) return diff;
  if (diff.value.code !== 0 && diff.value.code !== 1)
    return refuse(diff.value.err);
  return onPathAsync(dir, async () => {
    const destination = join(stateDir(), "ws-rm");
    await mkdir(destination, { recursive: true });
    const path = join(
      destination,
      `${name}-${Temporal.Now.instant().toString().replaceAll(":", "-")}-${crypto.randomUUID()}.patch`,
    );
    await writeFile(path, diff.value.out, { flag: "wx" });
    return path;
  });
}

async function materializeTrunkFile(
  repo: Repo,
  trunk: string,
  before: string,
  line: string,
): Promise<Result<void, WorkspaceError>> {
  const [encoded, type] = line.split("\t");
  const parsed = jsonOf(z.string().min(1)).safeParse(encoded);
  if (!parsed.success || type === undefined)
    return refuse(`invalid trunk entry: ${line}`);
  const target = join(before, parsed.data);
  const gitStore = join(repo.backing, ".jj", "repo", "store");
  const gitTarget =
    type === "symlink"
      ? await onPathAsync(join(gitStore, "git_target"), async () =>
          readFile(join(gitStore, "git_target"), "utf8"),
        )
      : undefined;
  if (gitTarget !== undefined && gitTarget.isErr()) return gitTarget;
  const content = await runStep(
    gitTarget !== undefined
      ? [
          "git",
          "--git-dir",
          resolve(gitStore, gitTarget.value.trim()),
          "show",
          `${trunk}:${parsed.data}`,
        ]
      : [
          "jj",
          "--no-pager",
          "--color=never",
          "--ignore-working-copy",
          "file",
          "show",
          "-r",
          trunk,
          "--",
          parsed.data,
        ],
    repo.backing,
  );
  if (content.isErr()) return content;
  if (content.value.code !== 0) return refuse(content.value.err);
  return onPathAsync(target, async () => {
    await mkdir(dirname(target), { recursive: true });
    if (type === "symlink") {
      await createSymlink(content.value.out.toString(), target);
      return;
    }
    await writeFile(target, content.value.out);
    if (type === "executable") await chmod(target, 0o755);
  });
}

async function removeBrokenWorkspace(
  repo: Repo,
  cfg: Config,
  graveyard: Graveyard,
  name: string,
  dir: string,
  registered: boolean,
  discardBroken: boolean,
): Promise<Result<void, WorkspaceError>> {
  const differences = await trackedDiskDifferences(repo, cfg, dir);
  if (differences.isErr()) return differences;
  if (differences.value.length > 0 && !discardBroken)
    return refuse(
      `${dir} is broken; tracked files differ from ${cfg.trunk}: ${differences.value.join(", ")}; use --discard-broken to save a patch and remove it`,
    );
  const guarded = await removalGuard(repo, dir);
  if (guarded.isErr()) return guarded;
  if (Bun.which("rip") === null)
    return refuse("rip is not on PATH: mise run install:tools");
  if (discardBroken) {
    const saved = await saveBrokenPatch(repo, cfg, name, dir);
    if (saved.isErr()) return saved;
    process.stderr.write(`ws: saved patch ${saved.value}\n`);
  }
  if (registered) {
    const forgotten = await jjOut(
      ["workspace", "forget", name],
      repo.backing,
      false,
    );
    if (forgotten.isErr()) return forgotten;
  }
  const moved = await exec(["rip", dir], dirname(dir), {
    GRAVEYARD: graveyard.path,
    RIP_GRAVEYARD: graveyard.path,
  });
  if (moved.isErr()) return refuse(`rip ${dir}: ${moved.error.message}`);
  return moved.value.code === 0
    ? Result.ok(undefined)
    : refuse(`rip ${dir} failed: ${moved.value.err.trim()}`);
}

const RunRecord = z.looseObject({
  id: z.string(),
  ticket: z.string().optional(),
  writes: z.array(z.string()).optional(),
  report_path: z.string().nullable().optional(),
  last_progress_path: z.string().nullable().optional(),
  state: z.string(),
  started_at: z.string().optional(),
  cwd: z.string().nullable().optional(),
  workspace: z.string().nullable().optional(),
  continues: z.string().nullable().optional(),
  end_commit: z.string().nullable().optional(),
  ended_at: z.string().nullable().optional(),
  returned: z.boolean().optional(),
  outcome: z.string().nullable().optional(),
  judgment: z.looseObject({ decision: z.string() }).nullable().optional(),
});
export type RunRecord = z.output<typeof RunRecord>;

/** The runs whose judgment decides: the ends of the lineage, the newest of them when their start times can be read. */
export function decidingRuns(lineage: RunRecord[]): RunRecord[] {
  // Continuations supersede their parents. Timestamps order unrelated runs, irrespective
  // of the order returned by the inventory. Missing/invalid dates retain all candidates.
  const parents = new Set(lineage.map((r) => r.continues));
  const leaves = lineage.filter((r) => !parents.has(r.id));
  const dates = leaves.map((r) =>
    parseInstant(r.started_at ?? "")
      .map((at) => at.epochMilliseconds)
      .unwrapOr(Number.NaN),
  );
  return dates.every((date) => Number.isFinite(date))
    ? leaves.filter((_, i) => dates[i] === Math.max(...dates))
    : leaves;
}

const allRejectedIn = (runs: RunRecord[]): boolean =>
  runs.every((run) => run.judgment?.decision === "reject");

/** Time to judge or continue a run before its workspace can go. */
const JUDGMENT_TIME_MS = 24 * 60 * 60 * 1000;
const hadTimeForJudgment = (run: RunRecord): boolean =>
  parseInstant(run.ended_at ?? "")
    .map(
      (at) =>
        Temporal.Now.instant().epochMilliseconds - at.epochMilliseconds >
        JUDGMENT_TIME_MS,
    )
    .unwrapOr(false);

/** Why the runs of a lineage still need their folder: one is going, or one has not had its time for a judgment. */
export function judgmentTimeLeft(lineage: RunRecord[]): string | undefined {
  const live = lineage.find((run) => !TERMINAL_STATES.has(run.state));
  if (live !== undefined)
    return `live or continuing run ${live.id} (${live.state})`;
  const recent = lineage.find((run) => !hadTimeForJudgment(run));
  return recent === undefined
    ? undefined
    : `run ${recent.id} ended less than 24 h ago, or its end is not recorded`;
}

/**
 * Why the runs keep the workspace, before anything looks at its content. A run that nobody judged in time no longer does:
 * then the content decides, and work that is not on trunk still keeps it.
 */
function runRemovalReason(
  dir: string,
  records: RunRecord[],
): string | undefined {
  const lineage = lineageOf(records, realOr(dir));
  const live = lineage.find((r) => !TERMINAL_STATES.has(r.state));
  if (live !== undefined)
    return `live or continuing run ${live.id} (${live.state})`;
  const deciding = decidingRuns(lineage);
  if (lineage.length > 0 && deciding.length === 0)
    return "cyclic run lineage; keep";
  const unjudged = deciding.find(
    (run) =>
      !["accept", "reject"].includes(run.judgment?.decision ?? "") &&
      !hadTimeForJudgment(run),
  );
  return unjudged === undefined
    ? undefined
    : `run ${unjudged.id} is unjudged; keep`;
}

export async function removalGuard(
  repo: Repo,
  dir: string,
  forgottenCommit?: string,
): Promise<Result<void, WorkspaceError>> {
  const records = await agxRecords(repo.backing);
  if (records.isErr()) return records;
  const reason = runRemovalReason(dir, records.value);
  if (reason !== undefined) return refuse(reason);
  const lineage = lineageOf(records.value, realOr(dir));
  const accepted = lineage.some((r) => r.judgment?.decision === "accept");
  if (!accepted && allRejectedIn(decidingRuns(lineage)))
    return Result.ok(undefined);
  const cfg = await readConfig(repo);
  if (cfg.isErr()) return cfg;
  const trunk = await landingTrunk(repo, cfg.value);
  if (trunk.isErr()) return trunk;
  if (trunk.value.commit === null)
    return refuse("cannot tell without trunk whether the work has landed");
  const tip =
    forgottenCommit === undefined
      ? await jjOut(
          ["log", "--no-graph", "-r", "@", "-T", "commit_id"],
          dir,
          true,
        )
      : Result.ok(forgottenCommit);
  const resolvedTip = tip.isOk()
    ? tip
    : await jjOut(
        ["log", "--no-graph", "-r", `${basename(dir)}@`, "-T", "commit_id"],
        repo.backing,
        true,
      );
  if (resolvedTip.isErr()) return resolvedTip;
  const tipCommit = resolvedTip.value.trim();
  const listed = await workspaces(repo);
  if (listed.isErr()) return listed;
  const workspace = listed.value.find((row) => realOr(row.dir) === realOr(dir));
  const landedRecord =
    workspace === undefined
      ? undefined
      : await matchingLandRecord(repo, workspace, trunk.value.commit);
  const baseline = landedRecord?.commit ?? trunk.value.commit;
  const work = await outstanding(repo, tipCommit, baseline);
  if (work.isErr()) return work;
  if (work.value.differing.length === 0) return Result.ok(undefined);
  const judgment = accepted ? "accepted" : "unjudged";
  const pathReason =
    landedRecord === undefined
      ? `${judgment} work has unlanded paths: ${work.value.differing.join(", ")}; land or reject it first`
      : `${judgment} work has unlanded paths: ${work.value.differing.join(", ")}; recorded landed commit ${baseline}`;
  return refuse(pathReason);
}

export async function agxRecords(
  cwd: string,
): Promise<Result<RunRecord[], WorkspaceError>> {
  const agx = await resolveAgxBinary();
  if (
    agx === "agx" &&
    Bun.which("agx", {
      PATH: process.env["PATH"] ?? "",
    }) === null
  )
    return refuse("agx is not on PATH: mise run deps");
  const ran = await exec([agx, "worker", "ls", "--all", "--json"], cwd);
  if (ran.isErr()) return refuse(`agx worker ls --json: ${ran.error.message}`);
  if (ran.value.code !== 0)
    return refuse(
      `agx worker ls --json failed (exit ${ran.value.code}): ${ran.value.err.trim()}`,
    );
  const json = jsonOf(z.array(RunRecord)).safeParse(ran.value.out);
  return json.success
    ? Result.ok(json.data)
    : refuse(`agx worker ls --json: unexpected output: ${json.error.message}`);
}

const realCache = new Map<string, string>();
export function realOr(path: string): string {
  const cached = realCache.get(path);
  if (cached !== undefined) return cached;
  const real = onPath(path, () => realpathSync(path));
  const resolved = real.isOk() ? real.value : path;
  realCache.set(path, resolved);
  return resolved;
}

export function within(path: string | null | undefined, dir: string): boolean {
  if (path === null || path === undefined || path === "") return false;
  const real = realOr(path);
  return real === dir || real.startsWith(dir + sep);
}

/** Records that touched `dir`, closed over `continues` links in both directions. */
export function lineageOf(records: RunRecord[], dir: string): RunRecord[] {
  const links = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    links.set(a, [...(links.get(a) ?? []), b]);
  };
  for (const r of records) {
    if (r.continues === null || r.continues === undefined) continue;
    link(r.id, r.continues);
    link(r.continues, r.id);
  }
  const seen = new Set<string>();
  const pending = records
    .filter((r) => within(r.workspace, dir) || within(r.cwd, dir))
    .map((r) => r.id);
  for (const id of pending) {
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(links.get(id) ?? []));
  }
  return records.filter((r) => seen.has(r.id));
}

/**
 * lineageOf for many folders at once. `continues` links runs both ways, so a lineage is a union of connected components:
 * they are found once in a time linear in the records, instead of once for each folder.
 */
export function lineagesOf(
  records: RunRecord[],
  dirs: string[],
): Map<string, RunRecord[]> {
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    let top = id;
    for (let up = parent.get(top); up !== undefined; up = parent.get(top))
      top = up;
    // Later searches from the same run take one step.
    for (let at = id; at !== top;) {
      const up = parent.get(at) ?? top;
      parent.set(at, top);
      at = up;
    }
    return top;
  };
  for (const { id, continues } of records) {
    if (continues === null || continues === undefined) continue;
    const [a, b] = [root(id), root(continues)];
    if (a !== b) parent.set(a, b);
  }
  const wanted = new Set(dirs);
  const rootsOf = new Map(dirs.map((dir) => [dir, new Set<string>()]));
  const members = new Map<string, RunRecord[]>();
  for (const run of records) {
    const component = root(run.id);
    const known = members.get(component);
    if (known === undefined) members.set(component, [run]);
    else known.push(run);
    for (const dir of [
      ...foldersAbove(run.workspace, wanted),
      ...foldersAbove(run.cwd, wanted),
    ])
      rootsOf.get(dir)?.add(component);
  }
  return new Map(
    dirs.map((dir) => [
      dir,
      [...(rootsOf.get(dir) ?? [])].flatMap((id) => members.get(id) ?? []),
    ]),
  );
}

/** Which of the folders hold a path: its ancestors are few, the folders many. */
function foldersAbove(
  path: string | null | undefined,
  folders: ReadonlySet<string>,
): string[] {
  if (path === null || path === undefined || path === "") return [];
  const held: string[] = [];
  let at = realOr(path);
  for (;;) {
    if (folders.has(at)) held.push(at);
    const up = dirname(at);
    if (up === at) return held;
    at = up;
  }
}

export type Workspace = {
  name: string;
  dir: string;
  target: string;
  commit?: string;
  change: string;
  age: string;
  /** When its commit was written, in epoch milliseconds. */
  committedMs?: number;
  rootMissing?: boolean;
  recordError?: string;
  main: boolean;
};
type JjCommit = {
  id: string;
  parents: string[];
  change: string;
  description: string;
  empty: boolean;
  trunk: boolean;
  remote: boolean;
  remoteBookmarks: string[];
  changedPaths: string[];
};
export type JjTreeFile = {
  object: string;
  type: "file" | "symlink" | "tree" | "git-submodule" | "conflict";
  executable: boolean;
};
/** object id, type, executable, path; the path is last, so whatever it contains stays in it. */
const TREE_ROW =
  /^([0-9a-f]*)\t(file|symlink|tree|git-submodule|conflict)\t(true|false)\t([^]+)$/u;
const TREE_ROW_TEMPLATE =
  'if(self.normal_value(), stringify(self.normal_value()), "") ++ "\\t" ++ self.file_type() ++ "\\t" ++ self.executable() ++ "\\t" ++ self.path() ++ "\\0"';
const TreeFileType = z.enum([
  "file",
  "symlink",
  "tree",
  "git-submodule",
  "conflict",
]);
const WorkspaceRowSchema = z.object({
  name: z.string().min(1),
  root: z.string().nullable(),
  target: z.string().min(1),
  change: z.string(),
});
const JjCommitSchema = z.object({
  id: z.string().min(1),
  parents: z.string(),
  change: z.string(),
  description: z.string(),
  empty: z.boolean(),
  trunk: z.boolean(),
  remote: z.boolean(),
  remoteBookmarks: z.string(),
  changedPaths: z.string(),
});
export type Classification = {
  reason: string;
  collect: boolean;
};

/** How long `rm` may spend listing the files of one workspace. */
const INVENTORY_TIMEOUT_MS = 60_000;
const PRESERVED_RESULT_BYTES_MAX = 16 * 1024 * 1024;

export function landState(ws: Workspace): string | undefined {
  const root = realOr(join(stateDir(), "land"));
  const dir = realOr(ws.dir);
  const state = dirname(dir);
  return basename(dir) === "workspace" && dirname(state) === root
    ? state
    : undefined;
}

async function landLockStatus(
  state: string,
): Promise<{ held: boolean; reason: string }> {
  const lock = join(state, "land.lock");
  const present = await onPathAsync(lock, async () => stat(lock));
  if (present.isErr()) {
    return PathMissing.is(present.error)
      ? { held: false, reason: "no live land lock" }
      : {
          held: true,
          reason: `land lock state is uncertain: ${present.error.message}`,
        };
  }
  const owner = await onPathAsync(join(lock, "owner.json"), async () =>
    Bun.file(join(lock, "owner.json")).text(),
  );
  if (owner.isErr())
    return {
      held: true,
      reason: `land lock ownership is uncertain: ${owner.error.message}`,
    };
  const holder = jsonOf(
    z.object({
      pid: z.number().int().positive(),
      host: z.string(),
      what: z.string().optional(),
    }),
  ).safeParse(owner.value);
  if (!holder.success)
    return {
      held: true,
      reason: "land lock ownership is uncertain: invalid owner.json",
    };
  const name = holder.data.what ?? "land process";
  const identity = `${name} PID ${holder.data.pid} on ${holder.data.host}`;
  return holder.data.host !== hostname() || pidAlive(holder.data.pid)
    ? { held: true, reason: `land lock is held by ${identity}` }
    : { held: false, reason: "land lock has no live owner" };
}

/** Format age outside jj's relative-date template, which can fail for fresh commits. */
function workspaceAge(timestamp: string): string {
  if (!/^-?\d+$/u.test(timestamp)) return "?";
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return "?";
  const elapsed = Math.max(
    0,
    Math.floor(Temporal.Now.instant().epochMilliseconds / 1000 - seconds),
  );
  if (elapsed < 1) return "now";
  for (const [unit, size] of [
    ["year", 31536000],
    ["month", 2592000],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ] as const) {
    if (elapsed >= size) {
      const count = Math.floor(elapsed / size);
      return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
    }
  }
  return "now";
}

/** Enumerate workspace name, path and target in one jj call. */
export async function workspaces(
  repo: Repo,
  includeMain = false,
): Promise<Result<Workspace[], WorkspaceError>> {
  const listed = await jjOut(
    [
      "-R",
      repo.backing,
      "workspace",
      "list",
      "-T",
      'json({"name" => self.name(), "root" => self.root(), "target" => self.target().commit_id(), "change" => self.target().change_id().short(12)}) ++ "\\t" ++ self.target().committer().timestamp().format("%s") ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (listed.isErr()) return listed;
  return Result.ok(parseWorkspaceList(repo, listed.value, includeMain));
}

export function parseWorkspaceList(
  repo: Repo,
  output: string,
  includeMain = false,
): Workspace[] {
  const found: Workspace[] = [];
  const lines = output.trim().split("\n").filter(Boolean);
  for (const [index, line] of lines.entries()) {
    const separator = line.indexOf("\t");
    const record = separator < 0 ? line : line.slice(0, separator);
    const timestamp = separator < 0 ? "" : line.slice(separator + 1);
    const parsed = jsonOf(WorkspaceRowSchema).safeParse(record);
    if (!parsed.success) {
      const name = "<invalid-workspace-" + String(index + 1) + ">";
      found.push({
        name,
        dir: join(repo.wsRoot, name),
        target: "",
        change: "?",
        age: "?",
        recordError:
          "invalid jj workspace list record " +
          String(index + 1) +
          ": " +
          parsed.error.message +
          "; raw line: " +
          line.slice(0, 300),
        main: false,
      });
      continue;
    }
    const row = parsed.data;
    const dir =
      row.root === null
        ? join(repo.wsRoot, row.name)
        : resolve(repo.backing, row.root);
    const main = row.root !== null && realOr(dir) === realOr(repo.backing);
    found.push({
      name: row.name,
      dir,
      target: row.target,
      commit: row.target,
      change: row.change,
      age: workspaceAge(timestamp),
      committedMs: Number(timestamp) * 1000,
      rootMissing: row.root === null,
      main,
    });
  }
  return includeMain ? found : found.filter((workspace) => !workspace.main);
}

/** One aggregate revset supplies ancestry, reachability, and tracked paths for all workspaces. */
function parseJjTreeFiles(
  encoded: string,
): Result<Map<string, JjTreeFile>, WorkspaceError> {
  const files = new Map<string, JjTreeFile>();
  for (const fileRow of encoded.split("\0").filter(Boolean)) {
    const [, object, kind, executable, path] = TREE_ROW.exec(fileRow) ?? [];
    const type = TreeFileType.safeParse(kind);
    if (object === undefined || path === undefined || !type.success)
      return refuse(`invalid tracked file row: ${fileRow.slice(0, 200)}`);
    files.set(path, {
      object,
      type: type.data,
      executable: executable === "true",
    });
  }
  return Result.ok(files);
}

/** Commits jj could not render; each maps to jj's raw message (truncated). */
export type CommitGraph = Map<string, JjCommit> & {
  unreadable: Map<string, string>;
  /** Tracked files per commit, read with `jj file list` the first time a classification needs them. */
  trees: Map<string, Promise<Result<Map<string, JjTreeFile>, WorkspaceError>>>;
};

const UNREADABLE_MESSAGE_LIMIT = 300;

export function emptyCommitGraph(): CommitGraph {
  return Object.assign(new Map<string, JjCommit>(), {
    unreadable: new Map<string, string>(),
    trees: new Map<
      string,
      Promise<Result<Map<string, JjTreeFile>, WorkspaceError>>
    >(),
  });
}

/** The files of a commit with their object ids, as the repository or workspace at `dir` names the commit. */
export async function filesOfCommit(
  dir: string,
  commit: string,
): Promise<Result<Map<string, JjTreeFile>, WorkspaceError>> {
  const out = await jjOut(
    ["file", "list", "-r", commit, "-T", TREE_ROW_TEMPLATE],
    dir,
    true,
  );
  return out.isOk() ? parseJjTreeFiles(out.value) : out;
}

/**
 * One commit's tracked files. The aggregate graph does not carry them: with hundreds of workspaces
 * it listed every file of every workspace tree each run, which took minutes. Only the workspaces
 * that reach the content comparison or the inventory need a tree, so each is read once, on demand.
 */
async function commitFiles(
  repo: Repo,
  graph: CommitGraph,
  commit: string,
): Promise<Result<Map<string, JjTreeFile>, WorkspaceError>> {
  const cached = graph.trees.get(commit);
  if (cached !== undefined) return cached;
  const read = filesOfCommit(repo.backing, commit);
  graph.trees.set(commit, read);
  return read;
}

/**
 * Parses one `commit_id<TAB>json` row per line. jj renders `<Error: ...>` in place of the json
 * value when a commit cannot be read; that marks only this commit unreadable, not the whole graph.
 */
export function parseCommitRows(
  output: string,
): Result<CommitGraph, WorkspaceError> {
  const graph = emptyCommitGraph();
  for (const line of output.trim().split("\n").filter(Boolean)) {
    const tab = line.indexOf("\t");
    if (tab <= 0)
      return refuse(
        "invalid aggregate workspace commit row: missing commit id: " +
          line.slice(0, UNREADABLE_MESSAGE_LIMIT),
      );
    const id = line.slice(0, tab);
    const payload = line.slice(tab + 1);
    const decoded = jsonText.safeParse(payload);
    if (!decoded.success) {
      graph.unreadable.set(id, payload.slice(0, UNREADABLE_MESSAGE_LIMIT));
      continue;
    }
    const parsed = JjCommitSchema.safeParse(decoded.data);
    if (!parsed.success)
      return refuse(
        "invalid aggregate workspace commit row: " + parsed.error.message,
      );
    const row = parsed.data;
    graph.set(row.id, {
      ...row,
      parents: row.parents.split(",").filter(Boolean),
      remoteBookmarks: row.remoteBookmarks
        .split(",")
        .filter(
          (bookmark) => bookmark.length > 0 && !bookmark.endsWith("@git"),
        ),
      changedPaths: row.changedPaths.split("\0").filter(Boolean),
    });
  }
  return Result.ok(graph);
}

async function commitGraph(
  repo: Repo,
  trunk: string | null,
): Promise<Result<CommitGraph, WorkspaceError>> {
  const trunkTest =
    trunk === null
      ? "false"
      : "self.contained_in(" + JSON.stringify("::(" + trunk + ")") + ")";
  const revisions =
    trunk === null ? "::working_copies()" : `::working_copies() | (${trunk})`;
  const changedPathsTest = `if(!empty && !(${trunkTest}) && !self.contained_in("::remote_bookmarks()"), self.diff().files().map(|file| file.path()).join("\\0"), "")`;
  const template =
    'commit_id ++ "\\t" ++ json({"id" => commit_id, "parents" => stringify(parents.map(|parent| parent.commit_id()).join(",")), "change" => change_id.short(12), "description" => description.first_line(), "empty" => empty, "trunk" => ' +
    trunkTest +
    ', "remote" => self.contained_in("::remote_bookmarks()"), "remoteBookmarks" => stringify(self.remote_bookmarks().map(|bookmark| if(bookmark.remote(), stringify(bookmark.name()) ++ "@" ++ stringify(bookmark.remote()), stringify(bookmark.name()))).join(",")), "changedPaths" => stringify(' +
    changedPathsTest +
    ')}) ++ "\\n"';
  const output = await jjOut(
    ["-R", repo.backing, "log", "--no-graph", "-r", revisions, "-T", template],
    repo.backing,
    true,
  );
  if (output.isErr()) return output;
  const commits = parseCommitRows(output.value);
  return commits;
}

/**
 * The commits whose workspace record can go without losing work: trunk or a remote holds every ancestor, or the ones they
 * lack are empty and have no description, as a working copy without edits is. One query for any number of commits.
 */
async function commitsWithNothingToLose(
  repo: Repo,
  commits: readonly string[],
  trunk: string | null,
): Promise<Result<ReadonlySet<string>, WorkspaceError>> {
  if (commits.length === 0) return Result.ok(new Set());
  const all = `(${commits.join(" | ")})`;
  const landed = [
    ...(trunk === null ? [] : [`::(${trunk})`]),
    "::remote_bookmarks()",
  ].join(" | ");
  const work = `((::${all}) ~ (${landed})) ~ (empty() & description(exact:""))`;
  const found = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `${all} ~ ((${work})::)`,
      "-T",
      'commit_id ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (found.isErr()) return found;
  return Result.ok(new Set(found.value.split("\n").filter(Boolean)));
}

async function verifyMissingWorkspaceForget(
  repo: Repo,
  missing: MissingWorkspaceForget,
): Promise<Result<void, WorkspaceError>> {
  const directory = await onPathAsync(missing.dir, async () =>
    lstat(missing.dir),
  );
  if (directory.isOk())
    return refuse("workspace directory reappeared before forgetting");
  if (!PathMissing.is(directory.error))
    return refuse(
      "cannot confirm missing workspace directory: " + directory.error.message,
    );

  const current = await workspaces(repo);
  if (current.isErr()) return current;
  const record = current.value.find(
    (workspace) => workspace.name === missing.name,
  );
  if (
    record === undefined ||
    realOr(record.dir) !== realOr(missing.dir) ||
    record.commit !== missing.commit
  )
    return refuse("workspace registration changed before forgetting");

  if (missing.rm === true) {
    const cfg = await readConfig(repo);
    if (cfg.isErr()) return cfg;
    if (
      protectedWorkspace(repo, cfg.value, {
        name: missing.name,
        dir: missing.dir,
      })
    )
      return refuse("workspace is kept by [ws].keep");
    const guard = await removalGuard(repo, missing.dir, missing.commit);
    if (guard.isErr()) return guard;
    const work = await unlanded(repo, cfg.value, missing.dir, missing.name, []);
    if (work.isErr()) return work;
    return work.value.length === 0
      ? Result.ok(undefined)
      : refuse(`workspace has unlanded changes: ${work.value.join(", ")}`);
  }

  const safe = await commitsWithNothingToLose(
    repo,
    [missing.commit],
    missing.trunk,
  );
  if (safe.isErr()) return safe;
  return safe.value.has(missing.commit) || missing.owner === "land"
    ? Result.ok(undefined)
    : refuse("its commit holds work that neither trunk nor a remote has");
}

function keepEntries(
  repo: Repo,
  cfg: Config,
  ws: Pick<Workspace, "name" | "dir">,
): string[] {
  return cfg.keep.filter((entry) => {
    if (entry === ws.name) return true;
    const path = entry.startsWith("~/")
      ? join(homedir(), entry.slice(2))
      : resolve(repo.backing, entry);
    return realOr(path) === realOr(ws.dir);
  });
}

export function protectedWorkspace(
  repo: Repo,
  cfg: Config,
  ws: Pick<Workspace, "name" | "dir">,
): boolean {
  return keepEntries(repo, cfg, ws).length > 0;
}

/** Freeze one real trunk commit for the whole repo; root is not a usable integration branch. */
export async function trunkCommit(
  repo: Repo,
  cfg: Config,
): Promise<Result<string | null, WorkspaceError>> {
  const resolved = await resolveTrunk(repo, cfg);
  return resolved.isOk() ? Result.ok(resolved.value.commit) : resolved;
}

/** Freeze the remote copy of the trunk bookmark when one exists. */
async function landingTrunk(
  repo: Repo,
  cfg: Config,
): Promise<
  Result<
    { commit: string | null; ref: string; unresolved?: string },
    WorkspaceError
  >
> {
  const local = await resolveTrunk(repo, cfg);
  if (local.isErr()) return local;
  // Unconfigured root with zero or several local candidates: carry resolveTrunk's diagnostic (names the candidates and the missing [ws].trunk setting) for the dry-run reason.
  if (local.value.commit === null)
    return Result.ok({
      commit: null,
      ref: cfg.trunk,
      ...(cfg.trunkConfigured ? {} : { unresolved: local.value.source }),
    });
  const names = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      local.value.commit,
      "-T",
      'self.local_bookmarks().map(|b| b.name()).join("\\n")',
    ],
    repo.backing,
    true,
  );
  if (names.isErr()) return names;
  const localNames = names.value.split("\n").filter(Boolean);
  const configuredName = cfg.trunk.split("@")[0] ?? cfg.trunk;
  let name: string | undefined;
  if (localNames.includes(configuredName)) name = configuredName;
  else if (localNames.length === 1) name = localNames[0];
  if (name === undefined)
    return Result.ok({ commit: local.value.commit, ref: cfg.trunk });
  const remote = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      "remote_bookmarks(exact:" + JSON.stringify(name) + ")",
      "-T",
      'self.remote_bookmarks().map(|b| if(b.remote() && b.remote() != "git", json({"ref" => stringify(b.name() ++ "@" ++ b.remote()), "id" => commit_id}) ++ "\\n", "")).join("")',
    ],
    repo.backing,
    true,
  );
  if (remote.isErr()) return remote;
  const rows = remote.value
    .split("\n")
    .filter(Boolean)
    .map((line) =>
      jsonOf(z.object({ ref: z.string(), id: z.string() })).safeParse(line),
    );
  if (rows.some((row) => !row.success))
    return refuse("cannot parse remote trunk bookmarks");
  const candidates = rows.flatMap((row) =>
    row.success && row.data.ref.startsWith(name + "@") ? [row.data] : [],
  );
  const origin = candidates.filter((row) => row.ref === name + "@origin");
  const selected = origin.length > 0 ? origin : candidates;
  if (selected.length === 0)
    return Result.ok({ commit: local.value.commit, ref: name });
  if (selected.length !== 1)
    return refuse(
      "remote trunk " + name + " must resolve to exactly one ref and commit",
    );
  const target = selected[0];
  if (target === undefined) return refuse("remote trunk disappeared");
  return Result.ok({ commit: target.id, ref: target.ref });
}

async function resolveTrunk(
  repo: Repo,
  cfg: Config,
): Promise<Result<{ commit: string | null; source: string }, WorkspaceError>> {
  const out = await jjOut(
    ["log", "--no-graph", "-r", cfg.trunk, "-T", 'commit_id ++ "\\n"'],
    repo.backing,
    true,
  );
  if (out.isErr()) return out;
  const ids = out.value.trim().split("\n").filter(Boolean);
  if (ids.length !== 1)
    return refuse(`trunk ${cfg.trunk} must resolve to exactly one commit`);
  const commit = ids[0] ?? null;
  const source = cfg.trunkConfigured
    ? `${CONFIG_FILE} [ws].trunk = ${JSON.stringify(cfg.trunk)}`
    : "jj trunk()";
  if (commit !== null && !/^0+$/u.test(commit))
    return Result.ok({ commit, source });
  if (cfg.trunkConfigured)
    return Result.ok({ commit: null, source: `${source} resolves to root` });
  const bookmarks = await jjOut(
    ["bookmark", "list", "-T", 'if(!remote, name ++ "\\n")'],
    repo.backing,
    true,
  );
  if (bookmarks.isErr()) return bookmarks;
  const local = new Set(bookmarks.value.trim().split("\n"));
  const candidates = ["alpha", "main", "master", "trunk"].filter((name) =>
    local.has(name),
  );
  if (candidates.length !== 1)
    return Result.ok({
      commit: null,
      source: `jj trunk() resolves to root; ${candidates.length} local candidate bookmarks${candidates.length > 0 ? ` (${candidates.join(", ")})` : ""}; missing trunk setting; ${trunkSettingHint(candidates[0] ?? "alpha")}`,
    });
  const bookmark = candidates[0] ?? "alpha";
  const fallback = await jjOut(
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
  if (fallback.isErr()) return fallback;
  const targets = fallback.value.trim().split("\n").filter(Boolean);
  if (targets.length !== 1 || /^0+$/u.test(targets[0] ?? ""))
    return Result.ok({
      commit: null,
      source: `local bookmark ${bookmark} has no single real commit; ${trunkSettingHint(bookmark)}`,
    });
  return Result.ok({
    commit: targets[0] ?? null,
    source: `local bookmark ${bookmark} (jj trunk() resolves to root)`,
  });
}

/** Zero-context edits anchored to the same base. Unsupported formats fail closed.
 * New-line offsets are deliberately excluded: unrelated earlier trunk edits shift them.
 */
function patchBlockEdits(block: string): Set<string> | null {
  const edits = new Set<string>();
  const lines = block.split("\n");
  const file = lines[0];
  if (
    file === undefined ||
    lines.some((line) =>
      /^(?:old mode|new mode|new file|deleted file|rename |copy |Binary|GIT binary)/u.test(
        line,
      ),
    )
  )
    return null;
  let key: string | undefined;
  let body: string[] = [];
  const flush = (): void => {
    if (key !== undefined) edits.add(JSON.stringify([file, key, body]));
  };
  for (const line of lines.slice(1)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/u.exec(line);
    if (header !== null) {
      flush();
      key = `${header[1]},${header[2] ?? "1"}`;
      body = [];
    } else if (key !== undefined && line !== "") body.push(line);
  }
  flush();
  if (key === undefined) return null;
  return edits;
}

function patchEdits(diff: string): Set<string> | null {
  const blocks = diff
    .split(/^diff --git /mu)
    .filter(Boolean)
    .map((block) => patchBlockEdits(block));
  if (blocks.some((block) => block === null)) return null;
  return new Set(
    blocks.flatMap((block) => (block === null ? [] : Array.from(block))),
  );
}

function patchesByFile(diff: string): Map<string, string> {
  return new Map(
    diff
      .split(/^diff --git /mu)
      .filter(Boolean)
      .map((block) => {
        const header = block.split("\n", 1).at(0);
        if (header === undefined) return ["", `diff --git ${block}`];
        return [header, `diff --git ${block}`];
      }),
  );
}

type ContentResult = {
  differing: string[];
  total: number;
  consumed: string[];
  integratedAt?: string;
  trunkDifferences?: string[];
  pushed?: string[];
};

/** Release notes are evidence: a missing changeset alone never proves that it landed. */
async function consumedChangesets(
  repo: Repo,
  tip: string,
  trunk: string,
  changed: string[],
): Promise<Result<string[], WorkspaceError>> {
  const consumed: string[] = [];
  for (const path of changed) {
    const tool = /^tools\/([^/]+)\/\.changes\/[^/]+\.md$/u.exec(path)?.[1];
    if (tool === undefined) continue;
    const present = await jjOut(
      ["file", "list", "-r", trunk, rootFileFileset(path)],
      repo.backing,
      true,
    );
    if (present.isErr()) return present;
    if (present.value.trim() !== "") continue;
    const note = await jjOut(
      ["file", "show", "-r", tip, rootFileFileset(path)],
      repo.backing,
      true,
    );
    if (note.isErr()) continue; // A deletion made by the workspace is handled by the tree comparison.
    const match =
      /^(?:---\n)?bump: (?:patch|minor|major)\n(?:---\n)?\n?([^\n]+)\n?$/u.exec(
        note.value.replaceAll("\r\n", "\n"),
      );
    if (match?.[1] === undefined) continue;
    const log = await jjOut(
      [
        "file",
        "show",
        "-r",
        trunk,
        rootFileFileset(`tools/${tool}/CHANGELOG.md`),
      ],
      repo.backing,
      true,
    );
    if (log.isOk() && log.value.split("\n").includes(`- ${match[1].trim()}`))
      consumed.push(path);
  }
  return Result.ok(consumed);
}

async function releaseMetadata(
  repo: Repo,
  tip: string,
  trunk: string,
  path: string,
): Promise<boolean> {
  const kind = basename(path);
  const fileset = rootFileFileset(path);
  const before = await jjOut(
    ["file", "show", "-r", tip, fileset],
    repo.backing,
    true,
  );
  const after = await jjOut(
    ["file", "show", "-r", trunk, fileset],
    repo.backing,
    true,
  );
  if (before.isErr() || after.isErr()) return false;
  if (
    kind === "CHANGELOG.md" &&
    before.value.startsWith("# Changelog\n") &&
    after.value.startsWith("# Changelog\n") &&
    after.value
      .trimEnd()
      .endsWith(before.value.slice("# Changelog\n".length).trim())
  )
    return true;
  if (kind !== "package.json") return false;
  const schema = jsonOf(
    z.looseObject({ version: z.string().regex(/^\d+\.\d+\.\d+$/u) }),
  );
  const a = schema.safeParse(before.value);
  const b = schema.safeParse(after.value);
  if (!a.success || !b.success) return false;
  const { version: av, ...ap } = a.data;
  const { version: bv, ...bp } = b.data;
  const aa = av.split(".").map(Number);
  const bb = bv.split(".").map(Number);
  const next = bb.findIndex((part, index) => part !== aa[index]);
  if (
    next >= 0 &&
    (bb[next] ?? 0) > (aa[next] ?? 0) &&
    JSON.stringify(ap) === JSON.stringify(bp)
  )
    return true;
  return false;
}

/** Compare each path separately: one unsupported binary/addition must not disable text containment. */
async function compareContent(
  repo: Repo,
  tip: string,
  trunk: string,
  base: string,
  changed: string[],
): Promise<Result<ContentResult, WorkspaceError>> {
  const notes = await consumedChangesets(repo, tip, trunk, changed);
  if (notes.isErr()) return notes;
  const consumed = notes.value;
  const releasedTools = new Set(consumed.map((path) => path.split("/")[1]));
  const differing: string[] = [];
  if (changed.length === 0) return Result.ok({ differing, total: 0, consumed });
  const summary = await jjOut(
    [
      "diff",
      "--from",
      tip,
      "--to",
      trunk,
      "--summary",
      "--",
      ...changed.map((path) => rootFileFileset(path)),
    ],
    repo.backing,
    true,
  );
  if (summary.isErr()) return summary;
  const entries = summary.value.split("\n").filter(Boolean);
  // Rename displays and unknown formats fall back to the individual tree comparison.
  const delta = entries.every((line) => /^[AMD] /u.test(line))
    ? new Set(entries.map((line) => line.slice(2)))
    : undefined;
  const pending = changed.filter(
    (path) =>
      !consumed.includes(path) && (delta === undefined || delta.has(path)),
  );
  if (pending.length === 0)
    return Result.ok({ differing, total: changed.length, consumed });
  const batch = await Promise.all(
    [tip, trunk].map(async (revision) =>
      jjOut(
        [
          "diff",
          "--from",
          base,
          "--to",
          revision,
          "--git",
          "--context",
          "0",
          "--",
          ...pending.map((path) => rootFileFileset(path)),
        ],
        repo.backing,
        true,
      ),
    ),
  );
  const [workBatch, integratedBatch] = batch;
  if (workBatch === undefined || integratedBatch === undefined)
    return refuse("missing diff comparison");
  if (workBatch.isErr()) return workBatch;
  if (integratedBatch.isErr()) return integratedBatch;
  const byRevision = [
    patchesByFile(workBatch.value),
    patchesByFile(integratedBatch.value),
  ];
  for (const path of changed) {
    if (consumed.includes(path)) continue;
    if (delta !== undefined && !delta.has(path)) continue;
    const fileset = rootFileFileset(path);
    // A recognized batch summary already tells us this exact file differs.
    // Only ambiguous rename/unknown displays need another per-file probe.
    const diff =
      delta === undefined
        ? await jjOut(
            ["diff", "--from", tip, "--to", trunk, "--summary", "--", fileset],
            repo.backing,
            true,
          )
        : Result.ok("differs");
    if (diff.isErr()) return Result.err(diff.error);
    if (diff.value.trim() === "") continue;
    const releaseFile = /^tools\/([^/]+)\/(package\.json|CHANGELOG\.md)$/u.exec(
      path,
    );
    if (
      releaseFile !== null &&
      releasedTools.has(releaseFile[1]) &&
      (await releaseMetadata(repo, tip, trunk, path))
    )
      continue;
    const patches = await Promise.all(
      [tip, trunk].map(async (revision, index) =>
        // Plain paths have unquoted git headers. Split the batch by file so an
        // unsupported binary/addition still affects only that file. Unusual
        // path quoting keeps the existing individual-file fallback.
        /^[A-Za-z0-9_./-]+$/u.test(path)
          ? Promise.resolve(
              Result.ok(byRevision[index]?.get(`a/${path} b/${path}`) ?? ""),
            )
          : jjOut(
              [
                "diff",
                "--from",
                base,
                "--to",
                revision,
                "--git",
                "--context",
                "0",
                "--",
                fileset,
              ],
              repo.backing,
              true,
            ),
      ),
    );
    const [work, integrated] = patches;
    if (work === undefined || integrated === undefined)
      return refuse("missing diff comparison");
    if (work.isErr()) return work;
    if (integrated.isErr()) return integrated;
    const wanted = patchEdits(work.value);
    const present = patchEdits(integrated.value);
    if (
      wanted === null ||
      present === null ||
      ![...wanted].every((edit) => present.has(edit))
    )
      differing.push(path);
  }
  return Result.ok({ differing, total: changed.length, consumed });
}

/** Recognize a release snapshot on trunk even if later trunk edits changed the same paths. */
export async function outstanding(
  repo: Repo,
  tip: string,
  trunk: string,
): Promise<Result<ContentResult, WorkspaceError>> {
  const conflicted = await jjOut(
    ["log", "--no-graph", "-r", tip, "-T", "conflict"],
    repo.backing,
    true,
  );
  if (conflicted.isErr()) return conflicted;
  if (conflicted.value.trim() === "true")
    return refuse("workspace has conflicts");
  const pending = await unlandedFrom(repo.backing, tip, trunk, true);
  if (pending.isErr()) return pending;
  if (pending.value.length === 0) {
    const pushed = await pushedBookmarks(repo.backing, tip, trunk);
    if (pushed.isErr()) return pushed;
    return Result.ok({
      differing: [],
      total: 0,
      consumed: [],
      ...(pushed.value.length === 0 ? {} : { pushed: pushed.value }),
    });
  }
  const base = `heads(::(${tip}) & ::(${trunk}))`;
  const paths = await jjOut(
    ["diff", "--from", base, "--to", tip, "--name-only"],
    repo.backing,
    true,
  );
  if (paths.isErr()) return paths;
  const changed = paths.value.split("\n").filter(Boolean);
  const current = await compareContent(repo, tip, trunk, base, changed);
  if (
    current.isErr() ||
    current.value.differing.length === 0 ||
    current.value.consumed.length === 0
  )
    return current;
  // Only release commits carrying this workspace's notes are candidates, never arbitrary history.
  const logs = [
    ...new Set(
      current.value.consumed.map(
        (path) => `tools/${path.split("/")[1]}/CHANGELOG.md`,
      ),
    ),
  ];
  const releases = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      `::(${trunk}) & (${logs.map((path) => `files(${JSON.stringify(path)})`).join(" | ")})`,
      "-T",
      'commit_id ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (releases.isErr()) return releases;
  for (const release of releases.value.trim().split("\n").filter(Boolean)) {
    if (release === trunk) continue;
    const landed = await compareContent(repo, tip, release, base, changed);
    if (landed.isErr()) return landed;
    if (landed.value.differing.length === 0)
      return Result.ok({
        ...landed.value,
        integratedAt: release,
        trunkDifferences: current.value.differing,
      });
  }
  return current;
}

function sameTrackedFile(
  left: JjTreeFile | undefined,
  right: JjTreeFile | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.type !== "conflict" &&
    right.type !== "conflict" &&
    left.object === right.object &&
    left.type === right.type &&
    left.executable === right.executable
  );
}

export function unlandedWorkspaceChange(
  ws: Workspace,
  commits: CommitGraph,
): {
  change: JjCommit | undefined;
  changes: JjCommit[];
  missing: string | undefined;
  remoteBookmarks: string[];
} {
  const pending = [ws.target];
  const seen = new Set<string>();
  const remoteBookmarks = new Set<string>();
  const changes: JjCommit[] = [];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const commit = commits.get(id);
    if (commit === undefined)
      return {
        change: undefined,
        changes: [],
        missing: commits.unreadable.has(id)
          ? `commit ${id} is unreadable: ${commits.unreadable.get(id)}`
          : `commit ${id} is absent from aggregate revset`,
        remoteBookmarks: [],
      };
    for (const bookmark of commit.remoteBookmarks)
      remoteBookmarks.add(bookmark);
    if (commit.trunk || commit.remote) continue;
    if (!commit.empty) changes.push(commit);
    pending.push(...commit.parents);
  }
  return {
    change: changes[0],
    changes,
    missing: undefined,
    remoteBookmarks: [...remoteBookmarks].toSorted(),
  };
}

/** Why the folder at the place of a workspace is not that workspace, or undefined when it is. Whatever else is there is not ours to touch. */
export async function foreignReason(
  repo: Repo,
  ws: Workspace,
): Promise<string | undefined> {
  const owner = jjWorkspace(ws.dir);
  if (owner.isErr()) {
    const metadata = brokenWorkspaceReason(owner.error);
    return metadata === undefined
      ? `workspace unavailable or foreign: ${ws.dir}`
      : `workspace metadata is invalid: ${metadata}`;
  }
  if (
    owner.value.root !== realOr(ws.dir) ||
    owner.value.backingRoot !== repo.backing
  )
    return `workspace unavailable or foreign: ${ws.dir}`;
  const path = join(ws.dir, ".jj", "working_copy", "checkout");
  const checkout = await onPathAsync(path, async () => readFile(path));
  if (checkout.isErr())
    return `workspace metadata is invalid: ${checkout.error.message}`;
  return checkout.value.includes(Buffer.from(ws.name))
    ? undefined
    : `workspace metadata is invalid: checkout does not identify ${ws.name}`;
}

const kept = (reason: string): Classification => ({
  reason,
  collect: false,
});

async function judgeRemoval(
  repo: Repo,
  cfg: Config,
  ws: Workspace,
  records: RunRecord[],
  commits: CommitGraph,
  trunk: string | null,
): Promise<Classification> {
  if (ws.main) return kept("main checkout is not removable");
  if (ws.recordError !== undefined) return kept(ws.recordError);
  if (ws.rootMissing === true)
    return kept(`workspace ${ws.name} has no recorded root path`);
  const foreign = await foreignReason(repo, ws);
  if (foreign !== undefined) return kept(foreign);
  if (protectedWorkspace(repo, cfg, ws)) return kept("declared in [ws].keep");
  const occupied = busy(realOr(ws.dir));
  if (occupied !== undefined) return kept(occupied);
  const lineage = lineageOf(records, realOr(ws.dir));
  const live = lineage.find((record) => !TERMINAL_STATES.has(record.state));
  if (live !== undefined)
    return kept(`live or continuing run ${live.id} (${live.state})`);
  const blocked = runRemovalReason(ws.dir, records);
  if (blocked !== undefined) return kept(blocked);
  const allRejected =
    lineage.length > 0 &&
    lineage.every((record) => record.judgment?.decision === "reject");
  const localRuns = records.filter(
    (record) =>
      record.workspace !== null &&
      record.workspace !== undefined &&
      realOr(record.workspace) === realOr(ws.dir),
  );
  const abandonedCutoff =
    Temporal.Now.instant().epochMilliseconds - 24 * 60 * 60 * 1000;
  const endedWithoutAcceptanceFor24h =
    !allRejected &&
    // --abandoned discards work that was rejected, never work that nobody judged.
    allRejectedIn(decidingRuns(lineage)) &&
    localRuns.length > 0 &&
    !lineage.some((record) => record.judgment?.decision === "accept") &&
    localRuns.every((record) => {
      const endedAt = record.ended_at;
      if (
        record.state !== "ended" ||
        endedAt === null ||
        endedAt === undefined ||
        record.outcome === null ||
        record.outcome === undefined
      )
        return false;
      const ended = parseInstant(endedAt);
      return ended.isOk() && ended.value.epochMilliseconds < abandonedCutoff;
    });
  const abandonedReason = `all runs ended without acceptance over 24h ago: ${localRuns.map((record) => `${record.id} (${record.outcome})`).join(", ")}`;
  // Whether a run started here does not decide safety: unlanded changes, unsnapshotted edits,
  // untracked content, live processes and [ws].keep keep a workspace either way.
  const recorded = lineage.length > 0;
  if (endedWithoutAcceptanceFor24h) return kept(abandonedReason);
  if (trunk === null)
    return kept("trunk resolves to root; cannot judge landed changes");
  const land = landState(ws);
  if (land !== undefined) {
    const lock = await landLockStatus(land);
    if (lock.held) return kept(lock.reason);
  }
  const pendingChange = unlandedWorkspaceChange(ws, commits);
  if (pendingChange.missing !== undefined)
    return kept(`cannot judge workspace changes: ${pendingChange.missing}`);
  const target = commits.get(ws.target);
  if (target === undefined)
    return kept(
      `workspace target ${ws.target} is absent from aggregate revset`,
    );
  const landedRecord = await matchingLandRecord(repo, ws, trunk);
  if (landedRecord === undefined && pendingChange.change !== undefined) {
    const targetFiles = await commitFiles(repo, commits, ws.target);
    const trunkFiles = await commitFiles(repo, commits, trunk);
    let treeFailure: string | undefined;
    if (trunkFiles.isErr()) treeFailure = trunkFiles.error.message;
    if (targetFiles.isErr()) treeFailure = targetFiles.error.message;
    if (targetFiles.isErr() || trunkFiles.isErr())
      return kept(
        commits.unreadable.has(trunk)
          ? `cannot compare workspace content with trunk ${trunk}: commit is unreadable: ${commits.unreadable.get(trunk)}`
          : `cannot compare workspace content with trunk ${trunk}: ${treeFailure}`,
      );
    const changedPaths = new Set(
      pendingChange.changes.flatMap((commit) => commit.changedPaths),
    );
    const matchingContent =
      changedPaths.size > 0 &&
      [...changedPaths].every((path) =>
        sameTrackedFile(
          targetFiles.value.get(path),
          trunkFiles.value.get(path),
        ),
      );
    const consumed =
      matchingContent && recorded
        ? await consumedChangesets(repo, ws.target, trunk, [...changedPaths])
        : Result.ok<string[]>([]);
    if (consumed.isErr())
      return kept(
        `cannot judge consumed changesets: ${consumed.error.message}`,
      );
    const landedByContent =
      matchingContent &&
      (!recorded ||
        lineage.some((record) => record.judgment?.decision === "accept") ||
        consumed.value.length > 0);
    if (!landedByContent) {
      const description = pendingChange.change.description.trim();
      return kept(
        `unlanded change ${pendingChange.change.change} (${description.length > 0 ? description : "no description"})`,
      );
    }
  }
  const resultDirs = allRejected
    ? lineage
        .filter((record) => /^[a-zA-Z0-9_-]+$/u.test(record.id))
        .map((record) => join(stateDir(), "runs", record.id))
    : [];
  const trackedFiles = await commitFiles(repo, commits, ws.target);
  if (trackedFiles.isErr())
    return kept(
      `cannot list tracked files of ${ws.target}: ${trackedFiles.error.message}`,
    );
  const inventory = await untrackedContent(
    ws.dir,
    cfg.regenerable,
    INVENTORY_TIMEOUT_MS,
    resultDirs,
    trackedFiles.value,
    async () => commitFiles(repo, commits, trunk),
  );
  if (inventory.isErr()) {
    const broken = brokenWorkspaceReason(inventory.error);
    return broken === undefined
      ? kept(`untracked inventory failed: ${inventory.error.message}`)
      : kept(`working-copy inventory is unavailable: ${broken}`);
  }
  if (inventory.value.trackedDifference !== undefined)
    return kept(
      `unsnapshotted working-copy changes: yes: ${inventory.value.trackedDifference}`,
    );
  if (inventory.value.count > 0)
    return kept(
      `untracked content: ${inventory.value.count} files (${inventory.value.paths.join(", ")})`,
    );
  return { reason: "nothing unlanded, no untracked content", collect: true };
}

async function preservedResult(
  dir: string,
  path: string,
  resultDirs: string[],
  deadline: number,
): Promise<boolean> {
  const preserved = await onPathAsync(join(dir, path), async () => {
    const source = join(dir, path);
    const sourceInfo = await lstat(source);
    if (
      !sourceInfo.isFile() ||
      sourceInfo.size > PRESERVED_RESULT_BYTES_MAX ||
      performance.now() >= deadline
    )
      return false;
    const bytes = await readFile(source);
    for (const runDir of preservationDirectories(resultDirs)) {
      if (
        performance.now() < deadline &&
        (await preservedResultCopy(
          dir,
          path,
          runDir,
          sourceInfo.size,
          bytes,
          deadline,
        ))
      )
        return true;
    }
    return false;
  });
  return preserved.isOk() && preserved.value;
}

function* preservationDirectories(resultDirs: string[]): Generator<string> {
  for (const runRoot of resultDirs) {
    yield join(runRoot, "results");
    yield join(runRoot, "harvest");
  }
}

async function preservedResultCopy(
  dir: string,
  path: string,
  runDir: string,
  sourceSize: number,
  bytes: Buffer,
  deadline: number,
): Promise<boolean> {
  const root = resolve(runDir);
  const copy = join(root, path);
  const equal = await onPathAsync(copy, async () => {
    const target = await realpath(copy);
    if (!target.startsWith(root + sep) || target.startsWith(realOr(dir) + sep))
      return false;
    const copyInfo = await lstat(copy);
    if (!copyInfo.isFile() || copyInfo.size !== sourceSize) return false;
    if (performance.now() >= deadline) return false;
    return bytes.equals(await readFile(copy));
  });
  return equal.isOk() && equal.value;
}

/** Inventory disk entries against the saved snapshot; never follow directory symlinks. */
const TRACKED_COMPARISON_CONCURRENCY = 32;

const fileObjects = new WeakMap<Map<string, JjTreeFile>, Set<string>>();
/** The ids of the contents that a commit holds, whatever their paths. */
function objectsOf(files: Map<string, JjTreeFile>): Set<string> {
  const known = fileObjects.get(files);
  if (known !== undefined) return known;
  const objects = new Set(
    [...files.values()]
      .filter((file) => file.type === "file")
      .map((file) => file.object),
  );
  fileObjects.set(files, objects);
  return objects;
}

/** Whether trunk holds the same bytes, at any path: removing this copy loses nothing. */
async function isHeldBy(objects: Set<string>, path: string): Promise<boolean> {
  const held = await onPathAsync(path, async () => {
    const info = await lstat(path);
    if (!info.isFile() || info.size > PRESERVED_RESULT_BYTES_MAX) return false;
    const bytes = await readFile(path);
    return ["sha1", "sha256"].some((algorithm) =>
      objects.has(
        createHash(algorithm)
          .update(`blob ${bytes.length}\0`)
          .update(bytes)
          .digest("hex"),
      ),
    );
  });
  return held.isOk() && held.value;
}

/** The Git directory behind the jj store that a workspace belongs to. */
async function gitDirOf(dir: string): Promise<Result<string, WorkspaceError>> {
  const owner = jjWorkspace(dir);
  if (owner.isErr()) return owner;
  const backing = join(owner.value.backingRoot, ".jj", "repo", "store");
  const target = await onPathAsync(join(backing, "git_target"), async () =>
    readFile(join(backing, "git_target"), "utf8"),
  );
  return target.isErr()
    ? refuse(`cannot locate the Git directory: ${target.error.message}`)
    : Result.ok(resolve(backing, target.value.trim()));
}

/** The files on disk that no index holds, as Git's ignore rules sort them. */
async function listedByGit(
  dir: string,
  rules: string[],
  excluded: string[],
  timeoutMs: number,
): Promise<Result<string[], WorkspaceError>> {
  const gitDir = await gitDirOf(dir);
  if (gitDir.isErr()) return gitDir;
  // An empty index makes Git apply ignore rules independently of the backing
  // checkout's index; jj's saved snapshot is the authority for tracked files.
  const listing = await runStep(
    [
      "git",
      `--git-dir=${gitDir.value}`,
      `--work-tree=${dir}`,
      "-c",
      "core.excludesFile=/dev/null",
      "ls-files",
      "--others",
      ...rules,
      "-z",
      "--",
      ".",
      ...excluded.map((root) => `:(exclude,literal)${root}`),
    ],
    dir,
    {
      env: {
        GIT_INDEX_FILE: join(tmpdir(), `agx-empty-index-${randomUUID()}`),
      },
      timeoutMs,
    },
  );
  if (listing.isErr()) return listing;
  return listing.value.code === 0
    ? Result.ok(listing.value.out.toString().split("\0").filter(Boolean))
    : refuse(`ignore inventory failed: ${listing.value.err.trim()}`);
}

/**
 * What tools write at any depth and write again. A .pyc outside __pycache__ can be a module that came without its source.
 */
const isMadeAgain = (path: string): boolean =>
  path.split("/").includes("node_modules") ||
  /(?:^|\/)__pycache__\/[^/]+\.pyc$/u.test(path);

/** Ignored files that nobody declared regenerable, with their sizes; a key or a local database can be among them. */
export async function ignoredContent(
  dir: string,
  regenerable: string[],
  timeoutMs: number,
  /** Whether the same bytes are kept elsewhere, so that nothing is lost with this copy. */
  keptElsewhere?: (path: string) => boolean | Promise<boolean>,
): Promise<Result<string[], WorkspaceError>> {
  const listed = await listedByGit(
    dir,
    ["--ignored", "--exclude-standard"],
    regenerable.map((path) => path.replace(/\/$/u, "")),
    timeoutMs,
  );
  if (listed.isErr()) return listed;
  const started = performance.now();
  const lost: string[] = [];
  for (const path of listed.value) {
    if (isStore(path) || isMadeAgain(path)) continue;
    // A file that nobody got to in time counts as lost and keeps the workspace.
    if (
      performance.now() - started < timeoutMs &&
      (await keptElsewhere?.(path)) === true
    )
      continue;
    lost.push(path);
  }
  return Result.ok(
    await Promise.all(
      lost.map(async (path) => {
        const info = await onPathAsync(join(dir, path), async () =>
          lstat(join(dir, path)),
        );
        return `${path} (${info.isOk() ? info.value.size : "unknown"} bytes)`;
      }),
    ),
  );
}

/** Why ignored files keep a workspace, in the words of rm and store. */
export function ignoredReason(files: string[]): string {
  return `ignored content: ${files.length} files (${files.slice(0, 5).join(", ")}); declare what can be made again in [ws].regenerable`;
}

/** rm takes ignored files along; whoever misses one finds its name here and the file in the graveyard. */
async function reportIgnored(ws: Workspace, cfg: Config): Promise<void> {
  const ignored = await ignoredContent(ws.dir, cfg.regenerable, 10_000);
  if (ignored.isErr() || ignored.value.length === 0) return;
  writeSync(
    2,
    `ws: ${ws.name} takes ${ignored.value.length} ignored files along: ${ignored.value.slice(0, 20).join(", ")}\n`,
  );
}

/** How a file on disk differs from the object that a commit holds for it. */
async function trackedFileDifference(
  dir: string,
  path: string,
  expected: JjTreeFile,
): Promise<string | undefined> {
  if (expected.object === "") return `cannot compare tracked file: ${path}`;
  const target = join(dir, path);
  const actual = await onPathAsync(target, async () => lstat(target));
  const inspectionError = (failed: { error: PathError }): string =>
    PathMissing.is(failed.error)
      ? `sparse or missing tracked file: ${path}`
      : `cannot inspect tracked file ${path}: ${failed.error.message}`;
  if (actual.isErr()) return inspectionError(actual);
  let content: Uint8Array;
  if (expected.type === "file" && actual.value.isFile()) {
    const read = await onPathAsync(target, async () => readFile(target));
    if (read.isErr()) return inspectionError(read);
    content = read.value;
  } else if (expected.type === "symlink" && actual.value.isSymbolicLink()) {
    const read = await onPathAsync(target, async () => readlink(target));
    if (read.isErr()) return inspectionError(read);
    content = Buffer.from(read.value);
  } else if (expected.type === "git-submodule" && actual.value.isDirectory()) {
    return undefined;
  } else if (expected.type === "tree" && actual.value.isDirectory()) {
    return undefined;
  } else {
    return `bytes differ at ${path}`;
  }
  let algorithm: "sha1" | "sha256" | undefined;
  if (expected.object.length === 40) algorithm = "sha1";
  else if (expected.object.length === 64) algorithm = "sha256";
  if (algorithm === undefined)
    return `cannot compare tracked file object id: ${path}`;
  const hash = createHash(algorithm)
    .update(`blob ${content.byteLength}\0`)
    .update(content)
    .digest("hex");
  if (hash !== expected.object) return `bytes differ at ${path}`;
  if (
    expected.type === "file" &&
    expected.executable !== ((actual.value.mode & 0o111) !== 0)
  )
    return `mode differs at ${path}`;
  return undefined;
}

/** Work on every item, at most `width` at once; the answers keep the order of the items. */
export async function inParallel<T, R>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) answers[index] = await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, width) }, worker));
  return answers;
}

/** The object ids of ordinary files, in their order. One Git process hashes them all: thousands of files would keep this thread busy. */
async function hashesOf(
  dir: string,
  paths: string[],
): Promise<Result<string[], WorkspaceError>> {
  if (paths.length === 0) return Result.ok([]);
  // Git reads one path a line and unquotes one that starts with a quote.
  const odd = paths.find((path) => /^"|\n/u.test(path));
  if (odd !== undefined)
    return refuse(`cannot hash a file of this name: ${JSON.stringify(odd)}`);
  const gitDir = await gitDirOf(dir);
  if (gitDir.isErr()) return gitDir;
  const ran = await runStep(
    [
      "git",
      `--git-dir=${gitDir.value}`,
      `--work-tree=${dir}`,
      "hash-object",
      "--no-filters",
      "--stdin-paths",
    ],
    dir,
    { input: paths.map((path) => `${path}\n`).join("") },
  );
  if (ran.isErr()) return ran;
  return ran.value.code === 0
    ? Result.ok(ran.value.out.toString().trimEnd().split("\n"))
    : refuse(ran.value.err.trim());
}

/** How ordinary files differ from their objects. */
async function hashedDifference(
  dir: string,
  files: [string, JjTreeFile][],
): Promise<string | undefined> {
  let mode: string | undefined;
  for (const [path, expected] of files) {
    const target = join(dir, path);
    const info = onPath(target, () => lstatSync(target));
    if (info.isErr())
      return PathMissing.is(info.error)
        ? `sparse or missing tracked file: ${path}`
        : `cannot inspect tracked file ${path}: ${info.error.message}`;
    if (!info.value.isFile()) return `bytes differ at ${path}`;
    if (expected.executable !== ((info.value.mode & 0o111) !== 0))
      mode ??= `mode differs at ${path}`;
  }
  const hashes = await hashesOf(
    dir,
    files.map(([path]) => path),
  );
  if (hashes.isErr())
    return `cannot compare tracked files: ${hashes.error.message}`;
  const differing = files.find(
    ([, expected], index) => hashes.value[index] !== expected.object,
  );
  return differing === undefined ? mode : `bytes differ at ${differing[0]}`;
}

/** The first difference that is found between a commit's files and the disk. */
export async function trackedDifferenceOf(
  dir: string,
  files: [string, JjTreeFile][],
  stopped: () => boolean = () => false,
): Promise<string | undefined> {
  // Git reads one path a line and unquotes one that starts with a quote; links are hashed by their target.
  const ordinary = files.filter(
    ([path, { type, object }]) =>
      type === "file" && object !== "" && !/^"|\n/u.test(path),
  );
  const taken = new Set(ordinary.map(([path]) => path));
  const others = await inParallel(
    files.filter(([path]) => !taken.has(path)),
    TRACKED_COMPARISON_CONCURRENCY,
    async ([path, expected]) =>
      stopped() ? undefined : trackedFileDifference(dir, path, expected),
  );
  return (
    others.find((difference) => difference !== undefined) ??
    (ordinary.length === 0 || stopped()
      ? undefined
      : hashedDifference(dir, ordinary))
  );
}

export async function untrackedContent(
  dir: string,
  regenerable: string[],
  timeoutMs = 10_000,
  resultDirs: string[] = [],
  trackedFiles?: Set<string> | Map<string, JjTreeFile>,
  /** Asked only when there is an untracked file. */
  trunkFiles?: () => Promise<Result<Map<string, JjTreeFile>, WorkspaceError>>,
): Promise<
  Result<
    {
      count: number;
      paths: string[];
      trackedDifference?: string;
    },
    WorkspaceError
  >
> {
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  let trackedDifference: string | undefined;
  const timeoutFailure = (): Result<never, WorkspaceError> =>
    refuse(
      `inventory timed out: limit ${timeoutMs}ms, elapsed ${Math.floor(performance.now() - startedAt)}ms`,
    );
  let files: Set<string>;
  const trackedDetails = trackedFiles instanceof Map ? trackedFiles : undefined;
  if (trackedFiles === undefined) {
    const tracked = await runStep(
      [
        "jj",
        "--no-pager",
        "--color=never",
        "--ignore-working-copy",
        "file",
        "list",
        "-T",
        'path ++ "\\0"',
      ],
      dir,
      { timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())) },
    );
    if (tracked.isErr())
      return performance.now() >= deadline ||
        tracked.error.message.includes("deadline exceeded")
        ? timeoutFailure()
        : tracked;
    if (performance.now() >= deadline) return timeoutFailure();
    if (tracked.value.code !== 0)
      return refuse(`jj file list failed: ${tracked.value.err.trim()}`);
    files = new Set(tracked.value.out.toString().split("\0").filter(Boolean));
  } else if (trackedFiles instanceof Map) {
    files = new Set(trackedFiles.keys());
  } else {
    files = new Set(trackedFiles);
  }
  const roots = regenerable.map((path) => path.replace(/\/$/u, ""));
  const isRegenerable = (path: string): boolean =>
    roots.some((root) => path === root || path.startsWith(`${root}/`));
  const listing = await listedByGit(
    dir,
    ["--exclude-standard"],
    roots,
    Math.max(1, Math.ceil(deadline - performance.now())),
  );
  if (listing.isErr())
    return performance.now() >= deadline ||
      listing.error.message.includes("deadline exceeded")
      ? timeoutFailure()
      : listing;
  const visible = new Set(listing.value);
  if (performance.now() >= deadline) return timeoutFailure();
  // Git has named every file that is not ignored. One that jj does not track settles the question, so nothing is walked
  // and no tracked file is read. A nested repository is named with a slash at its end and counts as content too.
  const untracked: string[] = [];
  let trunkObjects: Set<string> | undefined;
  for (const path of visible) {
    if (performance.now() >= deadline) return timeoutFailure();
    if (files.has(path) || isRegenerable(path) || isStore(path)) continue;
    // A filename alone is not evidence of preservation. Require an ordinary file
    // and an identical copy at the same relative path in a run's results/ tree.
    if (
      resultDirs.length > 0 &&
      (await preservedResult(dir, path, resultDirs, deadline))
    )
      continue;
    // Half of the time is for comparing; a file that nobody got to counts as untracked and keeps the workspace.
    trunkObjects ??= objectsOf(
      (await trunkFiles?.())?.unwrapOr(undefined) ??
        new Map<string, JjTreeFile>(),
    );
    if (
      performance.now() - startedAt < timeoutMs / 2 &&
      (await isHeldBy(trunkObjects, join(dir, path)))
    )
      continue;
    untracked.push(path);
  }
  if (untracked.length > 0)
    return Result.ok({
      count: untracked.length,
      paths: untracked.slice(0, 5),
    });
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const comparisons = [...(trackedDetails ?? [])].filter(
    ([path]) => !isRegenerable(path),
  );
  const timedOut = () => expired || performance.now() >= deadline;
  const timeoutDiagnostic = (): Result<never, WorkspaceError> =>
    timeoutFailure();
  const compareAll = async (): Promise<
    Result<
      {
        count: number;
        paths: string[];
        trackedDifference?: string;
      },
      WorkspaceError
    >
  > => {
    trackedDifference = await trackedDifferenceOf(dir, comparisons, timedOut);
    if (timedOut()) return timeoutDiagnostic();
    return Result.ok({
      count: 0,
      paths: [],
      ...(trackedDifference === undefined ? {} : { trackedDifference }),
    });
  };
  const timeout = new Promise<Result<never, WorkspaceError>>(
    (resolveTimeout) => {
      timer = setTimeout(
        () => {
          expired = true;
          resolveTimeout(timeoutDiagnostic());
        },
        Math.max(0, deadline - performance.now()),
      );
    },
  );
  const result = await Promise.race([compareAll(), timeout]);
  clearTimeout(timer);
  return result;
}

export async function registeredRepoPaths(): Promise<
  Result<string[], WorkspaceError>
> {
  const repos = await listAgxRepos();
  if (repos.isErr()) return repos;
  return Result.ok(repos.value.map((repo) => repo.root));
}

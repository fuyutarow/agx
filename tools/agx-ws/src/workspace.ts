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
  rename,
  lstat,
  readdir,
  readlink,
  rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { listAgxRepos } from "@agx/shared/agx-config.ts";
import { resolveAgxBinary } from "@agx/shared/path-dispatch.ts";
import { stateDir } from "#src/state-dir.ts";
import { xdgStateHome } from "@agx/shared/state-dir.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { jjWorkspace, refLocks } from "#src/jj-workspace.ts";
import { withWorkspaceLock } from "#src/lock.ts";
import { runStep } from "#src/subprocess.ts";
import type { Config, Repo } from "#src/config.ts";

for (const retired of ["AGX_DOCTOR_HOME", "AGX_DOCTOR_WORKSPACE"]) {
  if (process.env[retired] !== undefined) {
    process.stderr.write(`agx-ws: ${retired} is retired; unset it\n`);
    process.exit(2);
  }
}

/** For each name the commit that holds every file of its folder; agx ws store has compared them. */
type StoredIn = { storedIn: ReadonlyMap<string, string> };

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
  stored?: StoredIn,
): Promise<Result<string, WorkspaceError>> {
  if (args[0] === "workspace" && args[1] === "forget" && stored !== undefined) {
    const unmoved = await storedStill(cwd, args.slice(2), stored.storedIn);
    if (unmoved.isErr()) return unmoved;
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
    return refuse("jj is not on PATH: install it, 0.46.0 or newer");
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

/** Whether a folder can be buried here at all: asked before anything changes. */
export async function canBury(): Promise<Result<Graveyard, WorkspaceError>> {
  return Bun.which("rip") === null
    ? refuse("rip is not on PATH: install rm-improved")
    : checkGraveyard();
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
export function runRemovalReason(lineage: RunRecord[]): string | undefined {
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

/** Refuses to take away a folder that a run still needs. */
export async function removalGuard(
  repo: Repo,
  dir: string,
): Promise<Result<void, WorkspaceError>> {
  const records = await agxRecords(repo.backing);
  if (records.isErr()) return records;
  const reason = runRemovalReason(lineageOf(records.value, realOr(dir)));
  return reason === undefined ? Result.ok(undefined) : refuse(reason);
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

export function landState(ws: Workspace): string | undefined {
  const root = realOr(join(stateDir(), "land"));
  const dir = realOr(ws.dir);
  const state = dirname(dir);
  return basename(dir) === "workspace" && dirname(state) === root
    ? state
    : undefined;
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

const broken = (why: string) => ({
  kind: "broken" as const,
  reason: `workspace metadata is invalid: ${why}`,
});

/**
 * What is wrong with the folder at the place of a workspace, or undefined when it is that workspace. A foreign one is not ours to
 * touch; a broken one is ours, but its record in .jj is damaged.
 */
export async function folderFault(
  repo: Repo,
  ws: { name: string; dir: string },
): Promise<{ kind: "foreign" | "broken"; reason: string } | undefined> {
  const foreign = {
    kind: "foreign" as const,
    reason: `workspace unavailable or foreign: ${ws.dir}`,
  };
  // A whole .git holds the history of another repository; that of a workspace is a file at most.
  const git = await onPathAsync(ws.dir, async () =>
    lstat(join(ws.dir, ".git")),
  );
  if (git.isOk() && git.value.isDirectory()) return foreign;
  const owner = jjWorkspace(ws.dir);
  if (owner.isErr()) return broken(owner.error.message);
  if (
    owner.value.root !== realOr(ws.dir) ||
    owner.value.backingRoot !== repo.backing
  )
    return foreign;
  const path = join(ws.dir, ".jj", "working_copy", "checkout");
  const checkout = await onPathAsync(path, async () => readFile(path));
  if (checkout.isErr()) return broken(checkout.error.message);
  return checkout.value.includes(Buffer.from(ws.name))
    ? undefined
    : broken(`checkout does not identify ${ws.name}`);
}

/** Inventory disk entries against the saved snapshot; never follow directory symlinks. */
const TRACKED_COMPARISON_CONCURRENCY = 32;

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
  // The person's own ignore file counts too: jj reads it, and a file that only one of the two ignores would keep every folder.
  // An empty index makes Git apply ignore rules independently of the backing
  // checkout's index; jj's saved snapshot is the authority for tracked files.
  const listing = await runStep(
    [
      "git",
      `--git-dir=${gitDir.value}`,
      `--work-tree=${dir}`,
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
  /** What the commit holds: a file that .gitignore names may be tracked all the same. */
  tracked: ReadonlyMap<string, unknown>,
): Promise<Result<string[], WorkspaceError>> {
  const listed = await listedByGit(
    dir,
    ["--ignored", "--exclude-standard"],
    regenerable.map((path) => path.replace(/\/$/u, "")),
    timeoutMs,
  );
  if (listed.isErr()) return listed;
  const lost = listed.value.filter(
    (path) => !isStore(path) && !isMadeAgain(path) && !tracked.has(path),
  );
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

/** The files of a folder that Git does not ignore and `tracked` lacks. A nested repository is one entry, with a slash at its end. */
export async function untrackedContent(
  dir: string,
  regenerable: string[],
  timeoutMs: number,
  tracked: ReadonlySet<string>,
): Promise<Result<string[], WorkspaceError>> {
  const roots = regenerable.map((path) => path.replace(/\/$/u, ""));
  const listing = await listedByGit(
    dir,
    ["--exclude-standard"],
    roots,
    timeoutMs,
  );
  return listing.map((paths) =>
    [...new Set(paths)].filter(
      (path) =>
        !tracked.has(path) &&
        !isStore(path) &&
        !roots.some((root) => path === root || path.startsWith(`${root}/`)),
    ),
  );
}

export async function registeredRepoPaths(): Promise<
  Result<string[], WorkspaceError>
> {
  const repos = await listAgxRepos();
  if (repos.isErr()) return repos;
  return Result.ok(repos.value.map((repo) => repo.root));
}

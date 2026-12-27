import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Result } from "better-result";
import { stateDir } from "@agx/shared/state-dir.ts";
import { onPathAsync } from "@agx/shared/system.ts";
import { type Config, type Repo, readConfig } from "#src/config.ts";
import { refuse, type WorkspaceError } from "#src/errors.ts";
import {
  agxRecords,
  busy,
  checkGraveyard,
  common,
  decidingRuns,
  deleteTombstone,
  filesOfCommit,
  folderFault,
  type Graveyard,
  ignoredContent,
  ignoredReason,
  inParallel,
  jjOut,
  judgmentTimeLeft,
  landState,
  legacyWorkspaceName,
  lineageOf,
  lineagesOf,
  moveToTombstone,
  protectedWorkspace,
  realOr,
  resolveRepo,
  runRemovalReason,
  type RunRecord,
  trackedDifferenceOf,
  untrackedContent,
  untrackMiseWorkspace,
  updateStale,
  within,
  withLock,
  type WorkingProcess,
  workingProcesses,
  type Workspace,
  workspaces,
} from "#src/workspace.ts";

/** One workspace: stored in a commit and gone, due for that, or kept with the reason. */
export type StoreRow = {
  workspace: string;
  verdict: "stored" | "due" | "kept";
  commit: string | null;
  reason: string;
};

/**
 * Who says that a workspace is over: its age, its age with every run judged, or a person who names it. A person need not wait, and
 * the ignored files go to the graveyard with the folder, by name.
 */
type Choice = "aged" | "judged" | "named";

const INVENTORY_MS = 60_000;
/**
 * A workspace that no run used is over when nothing changed in it for this long. A person or a session made it by hand and may
 * be waiting for something, so it has longer than the result of a run.
 */
const UNUSED_DAYS = 7;
/**
 * Workspaces that go under one lock, so that the list of all workspaces and the run records are read once for them. A batch
 * starts at one and doubles: a run passes its budget by about the time it has already spent, and a waiting `agx ws add`
 * gets its turn after each.
 */
const BATCH_MAX = 16;
const PARALLEL = 8;

/** Every workspace that became a commit, one JSON object a line; it is written before the folder goes. */
export const storedPath = (): string => join(stateDir(), "ws-stored.jsonl");

async function recordStored(
  repo: Repo,
  ws: Workspace,
  commit: string,
  runs: RunRecord[],
): Promise<Result<void, WorkspaceError>> {
  const written = await onPathAsync(storedPath(), async () => {
    await mkdir(stateDir(), { recursive: true });
    await appendFile(
      storedPath(),
      `${JSON.stringify({
        at: Temporal.Now.instant().toString(),
        repo: repo.backing,
        workspace: ws.name,
        dir: ws.dir,
        commit,
        runs: runs.map((run) => run.id),
      })}\n`,
    );
  });
  return written.isOk()
    ? Result.ok(undefined)
    : refuse(`cannot record the stored commit: ${written.error.message}`);
}

/** Why a workspace without a run may still be somebody's: jj wrote its commit, or moved its folder to one, a short time ago. */
async function recentlyChanged(ws: Workspace): Promise<string | undefined> {
  const moved = await onPathAsync(ws.dir, async () =>
    stat(join(ws.dir, ".jj/working_copy/checkout")),
  );
  const last = Math.max(
    ws.committedMs ?? Number.NaN,
    moved.map((info) => info.mtimeMs).unwrapOr(0),
  );
  // An unreadable time compares as false, so it keeps the workspace.
  return Temporal.Now.instant().epochMilliseconds - last >=
    UNUSED_DAYS * 86_400_000
    ? undefined
    : `no run is recorded here, and it changed less than ${UNUSED_DAYS} days ago`;
}

/** Why the folder is still somebody's, or undefined when its runs are over and have had their time for a judgment. */
function stillInUse(
  repo: Repo,
  cfg: Config,
  ws: Workspace,
  lineage: RunRecord[],
  choice: Choice,
  processes: WorkingProcess[],
): string | undefined {
  if (ws.recordError !== undefined) return ws.recordError;
  if (protectedWorkspace(repo, cfg, ws)) return "declared in [ws].keep";
  if (landState(ws) !== undefined) return "a checkout of agx land";
  // agx makes workspaces only there; a folder elsewhere was put in its place by somebody who does not expect it to go.
  if (existsSync(ws.dir) && !within(realOr(ws.dir), realOr(repo.wsRoot)))
    return `outside ${repo.wsRoot}, where agx makes workspaces`;
  if (!existsSync(ws.dir) && !existsSync(dirname(ws.dir)))
    return `${dirname(ws.dir)} is not there; a disk may not be mounted`;
  const unjudged =
    choice === "judged"
      ? decidingRuns(lineage).find(
          (run) => run.judgment?.decision === undefined,
        )
      : undefined;
  if (unjudged !== undefined) return `run ${unjudged.id} is unjudged`;
  const runs =
    choice === "named" ? runRemovalReason(lineage) : judgmentTimeLeft(lineage);
  return runs ?? busy(realOr(ws.dir), processes);
}

/** What the folder itself says against storing it. */
const folderReason = async (
  repo: Repo,
  ws: Workspace,
  runs: RunRecord[],
  choice: Choice,
): Promise<string | undefined> =>
  (existsSync(ws.dir) ? (await folderFault(repo, ws))?.reason : undefined) ??
  (runs.length === 0 && choice !== "named"
    ? await recentlyChanged(ws)
    : undefined);

const DESCRIPTION = [
  "log",
  "--no-graph",
  "-r",
  "@",
  "-T",
  'if(empty, "empty", description)',
];

/** Puts every file into the workspace's commit. Each step writes to the repository, so workspaces take turns. */
async function intoCommit(
  cfg: Config,
  ws: Workspace,
  runs: RunRecord[],
): Promise<Result<void, WorkspaceError>> {
  // Without --ignore-working-copy jj takes the edits of tracked files into the commit first.
  let described = await jjOut(DESCRIPTION, ws.dir, false);
  if (described.isErr()) {
    // A stale workspace is brought up to date first; any other failure comes back from there as it is.
    const fresh = await updateStale(ws.dir);
    if (fresh.isErr()) return fresh;
    described = await jjOut(DESCRIPTION, ws.dir, false);
    if (described.isErr()) return described;
  }
  const files = await filesOfCommit(ws.dir, "@");
  if (files.isErr()) return files;
  const left = await untrackedContent(
    ws.dir,
    cfg.regenerable,
    INVENTORY_MS,
    new Set(files.value.keys()),
  );
  if (left.isErr()) return left;
  if (left.value.length > 0) {
    const tracked = await jjOut(["file", "track", "root:."], ws.dir, false);
    if (tracked.isErr()) return tracked;
    // jj file track only marks the new files; the next snapshot puts them into the commit, so this read takes one.
    described = await jjOut(DESCRIPTION, ws.dir, false);
    if (described.isErr()) return described;
  }
  if (described.value !== "") return Result.ok(undefined);
  const named = await jjOut(
    [
      "describe",
      "-m",
      `${ws.name}: content of the workspace, stored by agx ws store\n\nRuns: ${runs.length === 0 ? "none" : runs.map((run) => run.id).join(", ")}`,
    ],
    ws.dir,
    false,
  );
  return named.isOk() ? Result.ok(undefined) : named;
}

type Commits = {
  /** The working copy's commit. */
  target: string;
  /** The commit that holds the content: jj drops an empty one without a description, and its parent has the same files. */
  content: string;
};

async function commitsOf(
  repo: Repo,
): Promise<Result<Map<string, Commits>, WorkspaceError>> {
  const listed = await jjOut(
    [
      "workspace",
      "list",
      "-T",
      'name ++ "\\t" ++ target.commit_id() ++ "\\t" ++ if(target.empty() && target.description() == "", target.parents().map(|c| c.commit_id()).join(" "), target.commit_id()) ++ "\\n"',
    ],
    repo.backing,
    true,
  );
  if (listed.isErr()) return listed;
  return Result.ok(
    new Map(
      listed.value
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [name = "", target = "", content = ""] = line.split("\t");
          return [name, { target, content: content.split(" ")[0] ?? "" }];
        }),
    ),
  );
}

/** Why the folder holds something that the commit lacks, or undefined when the commit has every file of it. Writes nothing. */
async function missingFrom(
  cfg: Config,
  dir: string,
  commit: string,
): Promise<string | undefined> {
  const files = await filesOfCommit(dir, commit);
  if (files.isErr()) return files.error.message;
  const left = await untrackedContent(
    dir,
    cfg.regenerable,
    INVENTORY_MS,
    new Set(files.value.keys()),
  );
  if (left.isErr()) return left.error.message;
  if (left.value.length > 0)
    return `jj does not take ${left.value.length} files (${left.value.slice(0, 5).join(", ")}); snapshot.max-new-file-size limits the size`;
  const difference = await trackedDifferenceOf(dir, [...files.value]);
  return difference === undefined
    ? undefined
    : `the folder and its commit differ: ${difference}`;
}

/** Without a tombstone the folder was already gone. */
type Stored = { ws: Workspace; content: string; tombstone?: string };
type Outcomes = Map<string, Result<Stored, WorkspaceError>>;

/** Forget workspaces with one command, or one by one when jj refuses it, and take their folders away. */
async function forgetStored(
  repo: Repo,
  items: { ws: Workspace; commits: Commits }[],
  outcomes: Outcomes,
): Promise<void> {
  if (items.length === 0) return;
  const forgot = await jjOut(
    ["workspace", "forget", ...items.map(({ ws }) => ws.name)],
    repo.backing,
    // Forgetting does not concern the files of the main checkout, so jj need not look through them.
    true,
    {
      storedIn: new Map(
        items.map(({ ws, commits }) => [ws.name, commits.target]),
      ),
    },
  );
  if (forgot.isErr() && items.length > 1) {
    for (const item of items) await forgetStored(repo, [item], outcomes);
    return;
  }
  for (const { ws, commits } of items) {
    const { content } = commits;
    if (forgot.isErr()) outcomes.set(ws.name, forgot);
    else if (existsSync(ws.dir))
      outcomes.set(
        ws.name,
        (await moveToTombstone(ws.name, ws.dir)).map((tombstone) => ({
          ws,
          content,
          tombstone,
        })),
      );
    else outcomes.set(ws.name, Result.ok({ ws, content }));
  }
}

/** The runs of each workspace, by its name. */
function runsOf(
  records: RunRecord[],
  all: Workspace[],
): (ws: Workspace) => RunRecord[] {
  const lineages = lineagesOf(
    records,
    all.map((ws) => realOr(ws.dir)),
  );
  return (ws) => lineages.get(realOr(ws.dir)) ?? [];
}

/** The ignored files that no commit holds. One that .gitignore names may be tracked all the same; it goes into the commit. */
async function ignoredOnly(
  cfg: Config,
  dir: string,
): Promise<Result<string[], WorkspaceError>> {
  const tracked = await filesOfCommit(dir, "@");
  if (tracked.isErr()) return tracked;
  return ignoredContent(dir, cfg.regenerable, INVENTORY_MS, tracked.value);
}

/** Whether taking the folder into the commit changed its files. */
async function editedSince(
  repo: Repo,
  ws: Workspace,
  held: Commits | undefined,
): Promise<boolean> {
  if (held?.target === ws.commit) return false;
  if (held === undefined || ws.commit === undefined) return true;
  const changed = await jjOut(
    ["diff", "--from", ws.commit, "--to", held.target, "--name-only"],
    repo.backing,
    true,
  );
  return changed.isErr() || changed.value.trim() !== "";
}

/** Under the store lock: every workspace of the batch that is still over becomes a commit, and its folder leaves its place. */
async function storeBatch(
  repo: Repo,
  names: string[],
  choice: Choice,
): Promise<Result<Outcomes, WorkspaceError>> {
  const outcomes: Outcomes = new Map();
  const keep = (name: string, reason: string): void => {
    outcomes.set(name, refuse(reason));
  };
  // Read again under the lock: a run may have started, or somebody may have asked to keep the folder.
  const cfg = await readConfig(repo);
  if (cfg.isErr()) return cfg;
  const [listed, records] = await Promise.all([
    workspaces(repo),
    agxRecords(repo.backing),
  ]);
  if (listed.isErr()) return listed;
  if (records.isErr()) return records;
  const open: { ws: Workspace; runs: RunRecord[] }[] = [];
  const early = workingProcesses();
  const runsAt = runsOf(
    records.value,
    listed.value.filter((row) => names.includes(row.name)),
  );
  for (const name of names) {
    const ws = listed.value.find((row) => row.name === name);
    if (ws === undefined || ws.rootMissing === true) {
      keep(name, "the workspace went away meanwhile");
      continue;
    }
    const used =
      stillInUse(repo, cfg.value, ws, runsAt(ws), choice, early) ??
      (await folderReason(repo, ws, runsAt(ws), choice));
    if (used === undefined) open.push({ ws, runs: runsAt(ws) });
    else keep(name, used);
  }
  // What a folder that is gone held is in its commit already, as far as jj saw it.
  const ignored = await inParallel(open, PARALLEL, async ({ ws }) =>
    existsSync(ws.dir) ? ignoredOnly(cfg.value, ws.dir) : Result.ok([]),
  );
  const written: typeof open = [];
  for (const [index, item] of open.entries()) {
    const files = ignored[index];
    if (files === undefined || files.isErr()) {
      keep(item.ws.name, files?.error.message ?? "no answer");
      continue;
    }
    if (files.value.length > 0 && choice !== "named") {
      keep(item.ws.name, ignoredReason(files.value));
      continue;
    }
    if (files.value.length > 0)
      process.stderr.write(
        `ws: ${item.ws.name} takes ${files.value.length} ignored files along, which its commit does not hold: ${files.value.slice(0, 20).join(", ")}\n`,
      );
    const put = existsSync(item.ws.dir)
      ? await intoCommit(cfg.value, item.ws, item.runs)
      : Result.ok(undefined);
    if (put.isOk()) written.push(item);
    else keep(item.ws.name, put.error.message);
  }
  const commits = await commitsOf(repo);
  if (commits.isErr()) return commits;
  const compared = await inParallel(written, PARALLEL, async ({ ws }) => {
    const target = commits.value.get(ws.name)?.target;
    if (target === undefined) return "the workspace went away meanwhile";
    return existsSync(ws.dir)
      ? missingFrom(cfg.value, ws.dir, target)
      : undefined;
  });
  // The last look: a run or a process may have come while the files were compared.
  const lastRecords = await agxRecords(repo.backing);
  if (lastRecords.isErr()) return lastRecords;
  const late = workingProcesses();
  const runsNow = runsOf(
    lastRecords.value,
    written.map(({ ws }) => ws),
  );
  const going: { ws: Workspace; commits: Commits }[] = [];
  for (const [index, { ws, runs }] of written.entries()) {
    const held = commits.value.get(ws.name);
    const reason =
      compared[index] ??
      stillInUse(repo, cfg.value, ws, runsNow(ws), choice, late) ??
      // Nobody but the folder tells that such a workspace is in use: an edit that jj had not seen is a change of now.
      (choice !== "named" &&
      runs.length === 0 &&
      (await editedSince(repo, ws, held))
        ? "no run is recorded here, and it held an edit that jj had not seen"
        : undefined);
    if (reason !== undefined || held === undefined) {
      keep(ws.name, reason ?? "the workspace went away meanwhile");
      continue;
    }
    const recorded = await recordStored(repo, ws, held.content, runs);
    if (recorded.isErr()) {
      keep(ws.name, recorded.error.message);
      continue;
    }
    const mise = await onPathAsync(ws.dir, async () =>
      untrackMiseWorkspace(ws.dir, repo.backing),
    );
    if (mise.isErr())
      keep(ws.name, `mise cleanup ${ws.dir}: ${mise.error.message}`);
    else going.push({ ws, commits: held });
  }
  await forgetStored(repo, going, outcomes);
  return Result.ok(outcomes);
}

/** What became of one workspace of a batch; its folder is buried here, after the lock. */
async function settled(
  row: StoreRow,
  name: string,
  outcome: Result<Stored, WorkspaceError> | undefined,
  graveyard: Graveyard,
): Promise<StoreRow> {
  if (outcome === undefined)
    return { ...row, verdict: "kept", reason: "the batch gave no answer" };
  if (outcome.isErr())
    return { ...row, verdict: "kept", reason: outcome.error.message };
  const { ws, content, tombstone } = outcome.value;
  const buried =
    tombstone === undefined
      ? Result.ok(undefined)
      : await deleteTombstone(graveyard, tombstone, ws.dir);
  return buried.isErr()
    ? { ...row, verdict: "kept", reason: buried.error.message }
    : {
        ...row,
        verdict: "stored",
        commit: content,
        reason: `agx ws add ${name.replace(/^ws_/u, "")} --rev ${content.slice(0, 12)}`,
      };
}

const contentOf = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((entry) => entry !== ".jj" && entry !== ".git");

/** Moves the files of one folder into another, whose own files go. The stores of jj and Git stay where they are. */
async function moveContent(from: string, to: string): Promise<void> {
  for (const entry of await contentOf(to))
    await rm(join(to, entry), { recursive: true });
  for (const entry of await contentOf(from))
    await rename(join(from, entry), join(to, entry));
}

/**
 * Gives a folder that jj cannot read as a workspace, or no longer knows, a new record under the same name, so that its files can
 * become a commit like those of any other. Returns where the damaged record went.
 */
async function recordAnew(
  repo: Repo,
  name: string,
  dir: string,
): Promise<Result<string, WorkspaceError>> {
  const commits = await commitsOf(repo);
  if (commits.isErr()) return commits;
  const known = commits.value.get(name)?.content;
  const forget = async () =>
    jjOut(["workspace", "forget", name], repo.backing, true);
  // Before the folder moves: jj then also ends the worktree that Git has registered for this place.
  if (known !== undefined) {
    const forgot = await forget();
    if (forgot.isErr()) return forgot;
  }
  const aside = await moveToTombstone(name, dir);
  if (aside.isErr()) return aside;
  const checkedOut = async (base: string) =>
    jjOut(
      [
        "workspace",
        "add",
        "--name",
        name,
        "--sparse-patterns",
        "full",
        "--no-colocate",
        "-r",
        base,
        dir,
      ],
      repo.backing,
      false,
    );
  // The commit that jj knew comes first, for its history; when that one is unreadable, the files are compared with trunk.
  let made = await checkedOut(known ?? "trunk()");
  if (made.isErr() && known !== undefined) {
    await forget();
    await onPathAsync(dir, async () =>
      rm(dir, { recursive: true, force: true }),
    );
    made = await checkedOut("trunk()");
  }
  const filled = made.isOk()
    ? await onPathAsync(dir, async () => moveContent(aside.value, dir))
    : made;
  return filled.isOk()
    ? aside
    : refuse(
        `${filled.error.message}; the files of ${dir} are in ${aside.value} and ${dir}`,
      );
}

/** Whether jj must be told of the folder again before it can take the files. */
async function needsRecord(
  repo: Repo,
  ws: { name: string; dir: string },
  registered: boolean,
): Promise<Result<boolean, WorkspaceError>> {
  const fault = await folderFault(repo, ws);
  if (fault?.kind === "foreign") return refuse(fault.reason);
  if (fault !== undefined || !registered) return Result.ok(true);
  const read = await jjOut(
    ["log", "--no-graph", "-r", "@", "-T", "commit_id"],
    ws.dir,
    true,
  );
  return Result.ok(read.isErr());
}

/** Under the store lock: a folder that jj cannot read gets a new record, unless somebody still needs it. Returns the damaged one. */
async function repaired(
  repo: Repo,
  cfg: Config,
  ws: { name: string; dir: string },
  registered: boolean,
): Promise<Result<string | undefined, WorkspaceError>> {
  if (!existsSync(ws.dir)) return Result.ok(undefined);
  const anew = await needsRecord(repo, ws, registered);
  if (anew.isErr()) return anew;
  if (!anew.value) return Result.ok(undefined);
  const records = await agxRecords(repo.backing);
  if (records.isErr()) return records;
  const used = protectedWorkspace(repo, cfg, ws)
    ? "declared in [ws].keep"
    : (runRemovalReason(lineageOf(records.value, realOr(ws.dir))) ??
      busy(realOr(ws.dir)));
  return used === undefined
    ? recordAnew(repo, ws.name, ws.dir)
    : refuse(`${ws.dir}: ${used}`);
}

/** The workspace that a person names becomes a commit now, whatever its age, and its folder goes. */
export async function remove(options: {
  slug: string;
  repo: string;
}): Promise<Result<{ dir: string; commit: string }, WorkspaceError>> {
  const named = legacyWorkspaceName(options.slug);
  if (named.isErr()) return named;
  const name = named.value;
  const resolved = resolveRepo(options.repo);
  if (resolved.isErr()) return resolved;
  const repo = resolved.value;
  const cfg = await readConfig(repo);
  if (cfg.isErr()) return cfg;
  const pre = common(repo);
  if (pre.isErr()) return pre;
  const graveyard = await checkGraveyard();
  if (graveyard.isErr()) return graveyard;
  const dir = join(repo.wsRoot, name);
  const toBury: string[] = [];
  const done = await withLock<Stored>(
    repo,
    `agx ws rm ${options.slug}`,
    async () => {
      const listed = await workspaces(repo);
      if (listed.isErr()) return listed;
      const registered = listed.value.some((ws) => ws.name === name);
      if (!registered && !existsSync(dir))
        return refuse(`${name} is not registered and ${dir} does not exist`);
      const damaged = await repaired(
        repo,
        cfg.value,
        { name, dir },
        registered,
      );
      if (damaged.isErr()) return damaged;
      if (damaged.value !== undefined) toBury.push(damaged.value);
      const outcomes = await storeBatch(repo, [name], "named");
      if (outcomes.isErr()) return outcomes;
      const outcome = outcomes.value.get(name) ?? refuse("no answer");
      return outcome.isOk()
        ? outcome
        : refuse(`${dir}: ${outcome.error.message}`);
    },
  );
  const { tombstone } = done.unwrapOr<{ tombstone?: string }>({});
  if (tombstone !== undefined) toBury.push(tombstone);
  for (const folder of toBury) {
    const buried = await deleteTombstone(graveyard.value, folder, dir);
    if (buried.isErr())
      process.stderr.write(
        `ws: ${folder} could not be buried: ${buried.error.message}\n`,
      );
  }
  return done.map(({ content }) => ({ dir, commit: content }));
}

/** Workspaces whose runs are over become commits; their folders go. Nothing that jj cannot hold goes with them. */
export async function store(options: {
  repo: string;
  apply: boolean;
  budgetSeconds: number;
  limit: number;
  judgedOnly: boolean;
}): Promise<Result<StoreRow[], WorkspaceError>> {
  const started = performance.now();
  const { limit } = options;
  const choice: Choice = options.judgedOnly ? "judged" : "aged";
  const resolved = resolveRepo(options.repo);
  if (resolved.isErr()) return resolved;
  const repo = resolved.value;
  const cfg = await readConfig(repo);
  if (cfg.isErr()) return cfg;
  const graveyard = await checkGraveyard();
  if (graveyard.isErr()) return graveyard;
  const [listed, records] = await Promise.all([
    workspaces(repo),
    agxRecords(repo.backing),
  ]);
  if (listed.isErr()) return listed;
  if (records.isErr()) return records;
  const processes = workingProcesses();
  const runsAt = runsOf(records.value, listed.value);
  const rows = new Map<string, StoreRow>();
  const due: string[] = [];
  for (const ws of listed.value) {
    if (ws.main || ws.rootMissing === true) continue;
    const used =
      stillInUse(repo, cfg.value, ws, runsAt(ws), choice, processes) ??
      (await folderReason(repo, ws, runsAt(ws), choice));
    rows.set(ws.name, {
      workspace: ws.dir,
      verdict: used === undefined ? "due" : "kept",
      commit: null,
      reason: used ?? (existsSync(ws.dir) ? "over" : "its folder is gone"),
    });
    if (used === undefined) due.push(ws.name);
  }
  const later = (names: string[], reason: string): void => {
    for (const name of names) {
      const row = rows.get(name);
      if (row !== undefined) rows.set(name, { ...row, reason });
    }
  };
  const settle = async (
    name: string,
    outcomes: Result<Outcomes, WorkspaceError>,
  ): Promise<void> => {
    const row = rows.get(name);
    if (row === undefined) return;
    const outcome = outcomes.isErr() ? outcomes : outcomes.value.get(name);
    rows.set(name, await settled(row, name, outcome, graveyard.value));
  };
  if (options.apply) later(due.splice(limit), `beyond --limit ${limit}`);
  let size = 1;
  while (options.apply && due.length > 0) {
    const names = due.splice(0, size);
    size = Math.min(size * 2, BATCH_MAX);
    const outcomes = await withLock<Outcomes>(
      repo,
      names.length === 1
        ? `agx ws store ${names[0]}`
        : `agx ws store of ${names.length} workspaces`,
      async () => storeBatch(repo, names, choice),
      (reason) => refuse(`another agx ws command is at work: ${reason}`),
    );
    for (const name of names) await settle(name, outcomes);
    // Checked after a batch, so one goes through in any case: a repository whose listing alone takes the budget would never advance.
    if (performance.now() - started > options.budgetSeconds * 1000)
      later(due.splice(0), "out of time; the next run takes it");
  }
  return Result.ok([...rows.values()]);
}

import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Result } from "better-result";
import { stateDir } from "@agx/shared/state-dir.ts";
import { onPathAsync } from "@agx/shared/system.ts";
import { type Config, type Repo, readConfig } from "#src/config.ts";
import { refuse, type WorkspaceError } from "#src/errors.ts";
import {
  agxRecords,
  busy,
  checkGraveyard,
  decidingRuns,
  deleteTombstone,
  filesOfCommit,
  type Graveyard,
  ignoredContent,
  ignoredReason,
  inParallel,
  jjOut,
  judgmentTimeLeft,
  landState,
  lineagesOf,
  moveToTombstone,
  protectedWorkspace,
  realOr,
  resolveRepo,
  type RunRecord,
  trackedDifferenceOf,
  untrackedContent,
  untrackMiseWorkspace,
  updateStale,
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

const INVENTORY_MS = 60_000;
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

/** Why the folder is still somebody's, or undefined when its runs are over and have had their time for a judgment. */
function stillInUse(
  repo: Repo,
  cfg: Config,
  ws: Workspace,
  lineage: RunRecord[],
  judgedOnly: boolean,
  processes: WorkingProcess[],
): string | undefined {
  if (protectedWorkspace(repo, cfg, ws)) return "declared in [ws].keep";
  if (landState(ws) !== undefined) return "a checkout of agx land";
  if (lineage.length === 0) return "no run is recorded here";
  const unjudged = judgedOnly
    ? decidingRuns(lineage).find((run) => run.judgment?.decision === undefined)
    : undefined;
  if (unjudged !== undefined) return `run ${unjudged.id} is unjudged`;
  return judgmentTimeLeft(lineage) ?? busy(realOr(ws.dir), processes);
}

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
    [],
    new Set(files.value.keys()),
  );
  if (left.isErr()) return left;
  if (left.value.count > 0) {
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
      `${ws.name}: content of the workspace, stored by agx ws store\n\nRuns: ${runs.map((run) => run.id).join(", ")}`,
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
    [],
    new Set(files.value.keys()),
  );
  if (left.isErr()) return left.error.message;
  if (left.value.count > 0)
    return `jj does not take ${left.value.count} files (${left.value.paths.join(", ")}); snapshot.max-new-file-size limits the size`;
  const difference = await trackedDifferenceOf(dir, [...files.value]);
  return difference === undefined
    ? undefined
    : `the folder and its commit differ: ${difference}`;
}

type Stored = { ws: Workspace; content: string; tombstone: string };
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
    const moved = forgot.isErr()
      ? forgot
      : await moveToTombstone(ws.name, ws.dir);
    outcomes.set(
      ws.name,
      moved.map((tombstone) => ({ ws, content: commits.content, tombstone })),
    );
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

/** Under the store lock: every workspace of the batch that is still over becomes a commit, and its folder leaves its place. */
async function storeBatch(
  repo: Repo,
  names: string[],
  judgedOnly: boolean,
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
    const used = stillInUse(repo, cfg.value, ws, runsAt(ws), judgedOnly, early);
    if (used === undefined) open.push({ ws, runs: runsAt(ws) });
    else keep(name, used);
  }
  const ignored = await inParallel(open, PARALLEL, async ({ ws }) =>
    ignoredContent(ws.dir, cfg.value.regenerable, INVENTORY_MS),
  );
  const written: typeof open = [];
  for (const [index, item] of open.entries()) {
    const files = ignored[index];
    if (files === undefined || files.isErr()) {
      keep(item.ws.name, files?.error.message ?? "no answer");
      continue;
    }
    if (files.value.length > 0) {
      keep(item.ws.name, ignoredReason(files.value));
      continue;
    }
    const put = await intoCommit(cfg.value, item.ws, item.runs);
    if (put.isOk()) written.push(item);
    else keep(item.ws.name, put.error.message);
  }
  const commits = await commitsOf(repo);
  if (commits.isErr()) return commits;
  const compared = await inParallel(written, PARALLEL, async ({ ws }) => {
    const target = commits.value.get(ws.name)?.target;
    return target === undefined
      ? "the workspace went away meanwhile"
      : missingFrom(cfg.value, ws.dir, target);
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
      stillInUse(repo, cfg.value, ws, runsNow(ws), judgedOnly, late);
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
  const buried = await deleteTombstone(graveyard, tombstone, ws.dir);
  return buried.isErr()
    ? { ...row, verdict: "kept", reason: buried.error.message }
    : {
        ...row,
        verdict: "stored",
        commit: content,
        reason: `agx ws add ${name.replace(/^ws_/u, "")} --rev ${content.slice(0, 12)}`,
      };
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
  const { judgedOnly, limit } = options;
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
    const used = stillInUse(
      repo,
      cfg.value,
      ws,
      runsAt(ws),
      judgedOnly,
      processes,
    );
    rows.set(ws.name, {
      workspace: ws.dir,
      verdict: used === undefined ? "due" : "kept",
      commit: null,
      reason: used ?? "its runs are over",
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
      async () => storeBatch(repo, names, judgedOnly),
      (reason) => refuse(`another agx ws command is at work: ${reason}`),
    );
    for (const name of names) await settle(name, outcomes);
    // Checked after a batch, so one goes through in any case: a repository whose listing alone takes the budget would never advance.
    if (performance.now() - started > options.budgetSeconds * 1000)
      later(due.splice(0), "out of time; the next run takes it");
  }
  return Result.ok([...rows.values()]);
}

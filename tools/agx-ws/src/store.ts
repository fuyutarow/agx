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
  forgetAndTombstone,
  type Graveyard,
  ignoredContent,
  ignoredReason,
  jjOut,
  judgmentTimeLeft,
  landState,
  lineageOf,
  protectedWorkspace,
  realOr,
  resolveRepo,
  type RunRecord,
  untrackedContent,
  withLock,
  workingCopyDifference,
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
  records: RunRecord[],
  judgedOnly: boolean,
): string | undefined {
  if (protectedWorkspace(repo, cfg, ws)) return "declared in [ws].keep";
  if (landState(ws) !== undefined) return "a checkout of agx land";
  const lineage = lineageOf(records, realOr(ws.dir));
  if (lineage.length === 0) return "no run is recorded here";
  const unjudged = judgedOnly
    ? decidingRuns(lineage).find((run) => run.judgment?.decision === undefined)
    : undefined;
  if (unjudged !== undefined) return `run ${unjudged.id} is unjudged`;
  return judgmentTimeLeft(lineage) ?? busy(realOr(ws.dir));
}

/** Puts every file into the workspace's commit and proves it: what jj left out keeps the folder. */
async function contentInCommit(
  cfg: Config,
  ws: Workspace,
  runs: RunRecord[],
): Promise<Result<{ target: string; content: string }, WorkspaceError>> {
  const ignored = await ignoredContent(ws.dir, cfg.regenerable, INVENTORY_MS);
  if (ignored.isErr()) return ignored;
  if (ignored.value.length > 0) return refuse(ignoredReason(ignored.value));
  const tracked = await jjOut(["file", "track", "root:."], ws.dir, false);
  if (tracked.isErr()) return tracked;
  // jj file track only marks the new files; the next snapshot puts them into the commit, so this read takes one.
  const described = await jjOut(
    ["log", "--no-graph", "-r", "@", "-T", 'if(empty, "empty", description)'],
    ws.dir,
    false,
  );
  if (described.isErr()) return described;
  if (described.value === "") {
    const named = await jjOut(
      [
        "describe",
        "-m",
        `${ws.name}: content of the workspace, stored by agx ws store\n\nRuns: ${runs.map((run) => run.id).join(", ")}`,
      ],
      ws.dir,
      false,
    );
    if (named.isErr()) return named;
  }
  const left = await untrackedContent(ws.dir, cfg.regenerable, INVENTORY_MS);
  if (left.isErr()) return left;
  if (left.value.count > 0)
    return refuse(
      `jj does not take ${left.value.count} files (${left.value.paths.join(", ")}); snapshot.max-new-file-size limits the size`,
    );
  const difference = await workingCopyDifference(ws.dir);
  if (difference !== undefined)
    return refuse(`the folder and its commit differ: ${difference}`);
  const at = await jjOut(
    [
      "log",
      "--no-graph",
      "-r",
      "@",
      "-T",
      'commit_id ++ " " ++ if(empty && description == "", parents.map(|c| c.commit_id()).join(" "), commit_id)',
    ],
    ws.dir,
    true,
  );
  if (at.isErr()) return at;
  // jj drops an empty commit without a description with its workspace; the parent then holds the content.
  const [target = "", content = ""] = at.value.trim().split(" ");
  return Result.ok({ target, content });
}

async function storeOne(
  repo: Repo,
  name: string,
  graveyard: Graveyard,
  judgedOnly: boolean,
): Promise<Result<string, WorkspaceError>> {
  const folder = await withLock<{
    commit: string;
    dir: string;
    tombstone: string;
  }>(
    repo,
    `agx ws store ${name}`,
    async () => {
      // Read again under the lock: a run may have started, or somebody may have asked to keep the folder.
      const cfg = await readConfig(repo);
      if (cfg.isErr()) return cfg;
      const listed = await workspaces(repo);
      if (listed.isErr()) return listed;
      const ws = listed.value.find((row) => row.name === name);
      if (ws === undefined || ws.rootMissing === true)
        return refuse("the workspace went away meanwhile");
      const records = await agxRecords(repo.backing);
      if (records.isErr()) return records;
      const used = stillInUse(repo, cfg.value, ws, records.value, judgedOnly);
      if (used !== undefined) return refuse(used);
      const held = await contentInCommit(
        cfg.value,
        ws,
        lineageOf(records.value, realOr(ws.dir)),
      );
      if (held.isErr()) return held;
      const recorded = await recordStored(
        repo,
        ws,
        held.value.content,
        lineageOf(records.value, realOr(ws.dir)),
      );
      if (recorded.isErr()) return recorded;
      const gone = await forgetAndTombstone(repo, ws.name, ws.dir, {
        storedIn: held.value.target,
      });
      return gone.isErr()
        ? gone
        : Result.ok({
            commit: held.value.content,
            dir: ws.dir,
            tombstone: gone.value.tombstone,
          });
    },
    (reason) => refuse(`another agx ws command is at work: ${reason}`),
  );
  if (folder.isErr()) return folder;
  const { commit, dir, tombstone } = folder.value;
  const buried = await deleteTombstone(graveyard, tombstone, dir);
  return buried.isErr() ? buried : Result.ok(commit);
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
  const { judgedOnly } = options;
  const repo = resolveRepo(options.repo);
  if (repo.isErr()) return repo;
  const cfg = await readConfig(repo.value);
  if (cfg.isErr()) return cfg;
  const graveyard = await checkGraveyard();
  if (graveyard.isErr()) return graveyard;
  const listed = await workspaces(repo.value);
  if (listed.isErr()) return listed;
  const records = await agxRecords(repo.value.backing);
  if (records.isErr()) return records;
  const rows: StoreRow[] = [];
  let begun = 0;
  for (const ws of listed.value) {
    if (ws.main || ws.rootMissing === true) continue;
    const row = (
      verdict: StoreRow["verdict"],
      reason: string,
      commit: string | null = null,
    ) => rows.push({ workspace: ws.dir, verdict, commit, reason });
    const used = stillInUse(
      repo.value,
      cfg.value,
      ws,
      records.value,
      judgedOnly,
    );
    if (used !== undefined) {
      row("kept", used);
      continue;
    }
    if (!options.apply) {
      row("due", "its runs are over");
      continue;
    }
    if (performance.now() - started > options.budgetSeconds * 1000) {
      row("due", "out of time; the next run takes it");
      continue;
    }
    if (begun >= options.limit) {
      row("due", `beyond --limit ${options.limit}`);
      continue;
    }
    begun += 1;
    const stored = await storeOne(
      repo.value,
      ws.name,
      graveyard.value,
      judgedOnly,
    );
    if (stored.isErr()) row("kept", stored.error.message);
    else
      row(
        "stored",
        `agx ws add ${ws.name.replace(/^ws_/u, "")} --rev ${stored.value.slice(0, 12)}`,
        stored.value,
      );
  }
  return Result.ok(rows);
}

import { Result } from "better-result";
import { parseInstant } from "@agx/shared/system.ts";
import {
  agxRecords,
  realOr,
  registeredRepoPaths,
  resolveRepo,
  within,
  workspaces,
} from "#src/workspace.ts";
import { readConfig } from "#src/config.ts";

export async function doctorSummaries() {
  const paths = await registeredRepoPaths();
  if (paths.isErr()) return paths;
  const records = await agxRecords(process.cwd());
  if (records.isErr()) return records;
  const summaries = [];
  for (const path of paths.value) {
    const resolved = resolveRepo(path);
    if (resolved.isErr()) return resolved;
    const repo = resolved.value;
    const cfg = await readConfig(repo);
    if (cfg.isErr()) return cfg;
    const candidates = await workspaces(repo);
    if (candidates.isErr()) return candidates;
    const runs = records.value.filter(
      (run) =>
        run.state === "ended" &&
        run.returned !== undefined &&
        (run.judgment === null || run.judgment === undefined) &&
        (within(run.workspace, repo.backing) ||
          within(run.cwd, repo.backing) ||
          within(run.workspace, repo.wsRoot) ||
          within(run.cwd, repo.wsRoot) ||
          candidates.value.some(
            (ws) =>
              within(run.workspace, realOr(ws.dir)) ||
              within(run.cwd, realOr(ws.dir)),
          )),
    );
    const dates = runs.flatMap((run) => {
      const parsed = parseInstant(run.ended_at ?? "").map(
        (at) => at.epochMilliseconds,
      );
      return parsed.isOk() ? [parsed.value] : [];
    });
    const age =
      dates.length === 0 || dates.length !== runs.length
        ? null
        : Math.max(
            0,
            (Temporal.Now.instant().epochMilliseconds - Math.min(...dates)) /
              3_600_000,
          );
    summaries.push({
      type: "workspace_summary" as const,
      repo: repo.backing,
      workspace_count: candidates.value.length,
      unjudged_returned_runs: runs.length,
      oldest_unjudged_age_hours: age,
      unjudged_warn_hours: cfg.value.unjudgedWarnHours ?? 24,
    });
  }
  return Result.ok(summaries);
}

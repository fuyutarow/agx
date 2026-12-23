import type { ListedRun } from "#src/next/run-state.ts";
import { Result } from "better-result";
import { parseInstant } from "@agx/shared/system.ts";
import { completionFor } from "#src/next/completion.ts";
/** Observation-time elapsed values belong to the machine producer, not its reader. */
export function listingRows(rows: ListedRun[], at = Temporal.Now.instant()) {
  return rows.map((row) => {
    const elapsed = Result.all([
      parseInstant(row.started_at),
      row.ended_at === null ? Result.ok(at) : parseInstant(row.ended_at),
    ])
      .map(([started, ended]) =>
        Math.max(0, Math.floor(ended.since(started).total("seconds"))),
      )
      .unwrapOr(undefined);
    const listed = { ...row };
    delete listed.dispatcher_address;
    delete listed.end_notice;
    return Object.assign(listed, {
      elapsed_seconds: elapsed,
      completion: completionFor(row).completion,
    });
  });
}
/** Core-owned counts; empty dispatcher identities are unattributed. */
export function runningSummary(
  rows: { state: string; dispatcher_session: string | null }[],
) {
  const live = rows.filter((row) => row.state === "running");
  const attributed = live.flatMap((row) =>
    row.dispatcher_session === null || row.dispatcher_session.trim() === ""
      ? []
      : [row.dispatcher_session],
  );
  return {
    running: live.length,
    unattributed: live.length - attributed.length,
    sessions: Object.fromEntries(
      [...new Set(attributed)].map((session) => {
        const here = attributed.filter(
          (identity) => identity === session,
        ).length;
        return [session, { here, other: live.length - here }];
      }),
    ),
    noSession: { here: 0, other: live.length },
  };
}

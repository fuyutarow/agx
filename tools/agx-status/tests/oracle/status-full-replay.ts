#!/usr/bin/env bun
// Test-only full-replay oracle (reads records.jsonl). Never shipped.
// Preserve independent replay while following the worker contract's judgment ordering (C3).
import { homedir } from "node:os";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import { parseInstant } from "@agx/shared/system.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import pkg from "#package.json" with { type: "json" };

const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, pkg, cliArgv);
const nonEmpty = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;

function stateDir(env: NodeJS.ProcessEnv): string {
  const override =
    nonEmpty(env["AGX_NEXT_STATE_DIR"]) ?? nonEmpty(env["AGX_STATE_DIR"]);
  if (override !== undefined) return override;
  const stateHome =
    env["XDG_STATE_HOME"] === ""
      ? join(homedir(), ".local", "state")
      : (env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"));
  return join(stateHome, "agx-next");
}

const sessionCounts = z.object({
  here: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
});
const summary = z.object({
  running: z.number().int().nonnegative(),
  unattributed: z.number().int().nonnegative(),
  sessions: z.record(z.string(), sessionCounts),
  noSession: sessionCounts,
});
const listing = z.union([
  z.object({ runs: z.array(z.unknown()), summary }),
  z.array(z.unknown()),
]);
const snapshot = z.object({
  source: z.object({ size: z.number(), ino: z.number() }).nullish(),
  output: jsonOf(listing),
  capturedAt: z.number(),
  exit: z.literal(0),
});
const judgment = z.object({
  decision: z.string(),
  at: z.string(),
  legacy_key: z.string().optional(),
});
const runRow = z.object({
  id: z.string(),
  state: z.enum(["running", "ended"]),
  dispatcher_session: z.string().nullable(),
  workspace: z.string().optional(),
  ended_at: z.string().optional(),
  judgment: judgment.nullable(),
});
const event = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("started"),
    id: z.string(),
    dispatcher_session: z.string().nullable(),
    workspace: z.string(),
  }),
  z.object({
    kind: z.literal("ended"),
    id: z.string(),
    at: z.string().optional(),
  }),
  judgment.extend({ kind: z.literal("judged"), id: z.string() }),
]);
type Run = z.output<typeof runRow>;

async function readActions(dir: string, rows: unknown[], repo: string) {
  const runs = new Map<string, Run>();
  for (const row of rows) {
    const parsed = runRow.safeParse(row);
    if (parsed.success) runs.set(parsed.data.id, parsed.data);
  }
  const log = await Bun.file(join(dir, "records.jsonl"))
    .text()
    .catch(() => "");
  for (const line of log.slice(0, log.lastIndexOf("\n") + 1).split("\n")) {
    const parsed = jsonOf(event).safeParse(line);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (item.kind === "started") {
      runs.set(item.id, { ...item, state: "running", judgment: null });
      continue;
    }
    const run = runs.get(item.id);
    if (run === undefined) continue;
    if (item.kind === "ended") {
      run.state = "ended";
      run.ended_at = item.at;
    }
    if (item.kind !== "judged") continue;
    const decision = item.decision === "landed" ? "accept" : item.decision;
    if (decision !== "accept" && decision !== "reject") continue;
    const previous = run.judgment;
    const order =
      previous === null ? 1 : Temporal.Instant.compare(item.at, previous.at);
    // Latest instant wins. At a tie, current beats imported, imported keys sort
    // lexically, and current events retain canonical log order.
    const winsTie =
      item.legacy_key === undefined ||
      (previous?.legacy_key !== undefined &&
        item.legacy_key > previous.legacy_key);
    if (order > 0 || (order === 0 && winsTie))
      run.judgment = { ...item, decision };
  }
  const now = Temporal.Now.instant().epochMilliseconds;
  const cutoff = now - 24 * 60 * 60_000;
  const bySession: Record<string, number> = {};
  let repository = 0;
  for (const run of runs.values()) {
    if (run.state !== "ended") continue;
    const belongs =
      run.workspace !== undefined &&
      (run.workspace === repo ||
        run.workspace.startsWith(`${repo}/`) ||
        run.workspace.startsWith(`${repo}.ws/`));
    const endedAt = parseInstant(run.ended_at ?? "")
      .map((at) => at.epochMilliseconds)
      .unwrapOr(Number.NaN);
    const recent = endedAt >= cutoff && endedAt <= now;
    if (run.judgment === null && recent && belongs) repository++;
    if (run.judgment === null && recent && run.dispatcher_session !== null)
      Object.defineProperty(bySession, run.dispatcher_session, {
        value:
          (Object.hasOwn(bySession, run.dispatcher_session)
            ? (bySession[run.dispatcher_session] ?? 0)
            : 0) + 1,
        enumerable: true,
        configurable: true,
      });
  }
  return {
    by_session: bySession,
    repository,
    land: 0,
    why: null,
  };
}

/** The tests call this from the main checkout itself, so the folder is the repository. */
async function readStatus(env: NodeJS.ProcessEnv, repo: string) {
  const dir = stateDir(env);
  const paths = {
    current: join(dir, "current-runs.json"),
    records: join(dir, "records.jsonl"),
  };
  const [records, currentText] = await Promise.all([
    stat(paths.records).catch(() => null),
    Bun.file(paths.current)
      .text()
      .catch(() => null),
  ]);
  const current =
    currentText === null ? undefined : jsonOf(snapshot).safeParse(currentText);
  const snap = current?.success === true ? current.data : undefined;
  const runsStale =
    snap?.source?.size !== records?.size || snap?.source?.ino !== records?.ino;
  const runListing = snap?.output;
  let rows: unknown[] = [];
  if (runListing !== undefined)
    rows = Array.isArray(runListing) ? runListing : runListing.runs;
  const actions = await readActions(dir, rows, repo);
  let runOutput: Record<string, unknown>;
  if (snap === undefined) {
    runOutput = {
      source: "unknown",
      captured_at: null,
      age_s: null,
      reason: "snapshot unavailable",
      rows: null,
      summary: null,
    };
  } else {
    let runSummary = null;
    if (runListing !== undefined && !Array.isArray(runListing))
      runSummary = runListing.summary;
    runOutput = {
      source: runsStale ? "stale" : "current",
      captured_at: snap.capturedAt,
      age_s: runsStale
        ? Math.max(
            1,
            Math.floor(
              (Temporal.Now.instant().epochMilliseconds - snap.capturedAt) /
                1000,
            ),
          )
        : 0,
      reason: null,
      rows,
      summary: runSummary,
    };
  }
  return {
    schema: 1,
    poll_after_ms: 60000,
    runs: runOutput,
    workspaces: null,
    findings: null,
    judgments: actions,
  };
}

const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("agx-status: unknown option '--__proto__'\n");
    process.exit(2);
  }
};
await cli(
  {
    name: "agx-status",
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    flags: {
      json: { type: Boolean, description: "emit status as JSON" },
      cwd: {
        type: String,
        description: "repository path (default: current directory)",
      },
    },
    help: { description: "Read-only summary of agx state files." },
  },
  async (args) => {
    if (args.flags.json !== true) {
      process.stderr.write("Usage: agx-status --json [--cwd DIR]\n");
      process.exitCode = 2;
      return;
    }
    process.stdout.write(
      `${JSON.stringify(await readStatus(process.env, args.flags.cwd ?? process.cwd()))}\n`,
    );
  },
);

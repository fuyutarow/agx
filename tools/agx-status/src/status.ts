#!/usr/bin/env bun
import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { physicalPath } from "@agx/shared/physical-path.ts";
import { doctorSources } from "@agx/shared/doctor-aggregate.ts";
import { parseInstant } from "@agx/shared/system.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import pkg from "#package.json" with { type: "json" };

import { stateDir, checkState } from "#src/state-dir.ts";

import { readDoctorResponse, pollAfterMs } from "@agx/agx/refresh.ts";

// Reject conflicting location flags before even checking the state directory.
const rawArgs = process.argv.slice(2);
const separator = rawArgs.indexOf("--");
const options = separator < 0 ? rawArgs : rawArgs.slice(0, separator);
if (
  options.some((arg) => arg === "--repo" || arg.startsWith("--repo=")) &&
  options.some((arg) => arg === "--cwd" || arg.startsWith("--cwd="))
) {
  process.stderr.write(
    "agx-status: --repo and --cwd cannot be used together\n",
  );
  process.exit(2);
}
await checkState();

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
const endedRun = z.object({
  id: z.string(),
  dispatcher_session: z.string().nullable(),
  workspace: z.string(),
  ended_at: z.string(),
  judgment: z.object({ decision: z.string() }).nullable(),
});
const snapshot = z.object({
  /** The log that the snapshot was made from, as far as it had grown. */
  source: z
    .object({ size: z.number(), ino: z.number(), dev: z.number() })
    .nullable()
    .optional(),
  output: jsonOf(listing),
  capturedAt: z.number(),
  exit: z.literal(0),
  endedRuns: z.array(endedRun).optional(),
});
type Published = z.output<typeof snapshot>;

/** The main checkout that a folder belongs to: `agx ws add` puts the workspaces of <repo> at <repo>.ws/ws_<name>. */
function repositoryOf(folder: string): string | undefined {
  const parent = dirname(folder);
  if (basename(folder).startsWith("ws_") && parent.endsWith(".ws"))
    return parent.slice(0, -".ws".length);
  if ([".jj", ".git"].some((store) => existsSync(join(folder, store))))
    return folder;
  return parent === folder ? undefined : repositoryOf(parent);
}

/** Judgment counts from the ended-run facts agx-worker publishes; records.jsonl is never read. */
function readActions(
  published: Published | undefined,
  repo: string | undefined,
) {
  const now = Temporal.Now.instant().epochMilliseconds;
  const cutoff = now - 24 * 60 * 60_000;
  const bySession: Record<string, number> = {};
  let repository = 0;
  const belongs = (workspace: string): boolean =>
    repo !== undefined &&
    (workspace === repo ||
      workspace.startsWith(`${repo}/`) ||
      workspace.startsWith(`${repo}.ws/`));
  for (const run of published?.endedRuns ?? []) {
    const endedAt = parseInstant(run.ended_at)
      .map((at) => at.epochMilliseconds)
      .unwrapOr(Number.NaN);
    const recent = endedAt >= cutoff && endedAt <= now;
    if (run.judgment !== null || !recent) continue;
    if (belongs(run.workspace)) repository++;
    if (run.dispatcher_session !== null)
      Object.defineProperty(bySession, run.dispatcher_session, {
        value:
          (Object.hasOwn(bySession, run.dispatcher_session)
            ? (bySession[run.dispatcher_session] ?? 0)
            : 0) + 1,
        enumerable: true,
        configurable: true,
      });
  }
  let why: string | null = null;
  if (repo === undefined)
    why = "repository scope unavailable; agx worker doctor";
  else if (published?.endedRuns === undefined)
    why = "judgment facts unpublished; agx worker doctor";
  // Which accepted work still waits is not known here; the reader of dotfiles requires the number.
  return { by_session: bySession, repository, land: 0, why };
}

async function readStatus(env: NodeJS.ProcessEnv, directory: string) {
  const cwd = await physicalPath(directory);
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
  // The log only grows, so the same file at the same size holds what the snapshot was made from.
  const runsStale =
    snap?.source === undefined ||
    snap.source === null ||
    records === null ||
    snap.source.size !== records.size ||
    snap.source.ino !== records.ino ||
    snap.source.dev !== records.dev;
  const runListing = snap?.output;
  let rows: unknown[] = [];
  if (runListing !== undefined)
    rows = Array.isArray(runListing) ? runListing : runListing.runs;
  const actions = readActions(snap, repositoryOf(cwd));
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
  const aggregate = await readDoctorResponse(env);
  let statusFindings: Record<string, unknown> | null = null;
  if (aggregate !== undefined && aggregate !== null) {
    statusFindings = {
      ...aggregate,
      stale:
        aggregate.stale ||
        !aggregate.complete ||
        Temporal.Now.instant().epochMilliseconds - aggregate.captured_at >=
          pollAfterMs ||
        !Bun.deepEquals(aggregate.sources, await doctorSources(env)),
    };
  }
  return {
    schema: 1,
    poll_after_ms: pollAfterMs,
    runs: runOutput,
    workspaces: null, // The reader of dotfiles requires the key.
    findings: statusFindings,
    judgments: actions,
  };
}

const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("agx-status: unknown option '--__proto__'\n");
    process.exit(2);
  }
};
const emit = async (cwd: string): Promise<void> => {
  process.stdout.write(
    `${JSON.stringify(await readStatus(process.env, cwd))}\n`,
  );
};

/** The two forms every caller uses; everything else (help, version, errors) goes to cleye. */
const operandOf = (value: string | undefined): string | undefined =>
  value === undefined || value === "" || value.startsWith("-")
    ? undefined
    : value;
function plainInvocation(argv: string[]): { cwd: string | undefined } | null {
  const [first, second, third] = argv;
  if (argv.length === 1 && first === "--json") return { cwd: undefined };
  if (argv.length !== 3) return null;
  let cwd: string | undefined;
  if (first === "--json" && (second === "--cwd" || second === "--repo"))
    cwd = operandOf(third);
  if ((first === "--cwd" || first === "--repo") && third === "--json")
    cwd = operandOf(second);
  return cwd === undefined ? null : { cwd };
}

// Loading cleye and the shared CLI wrapper costs more than the status read itself.
async function parsedInvocation(): Promise<void> {
  const { cli: cleyeCli } = await import("cleye");
  const { standardCli } = await import("@agx/shared/cli.ts");
  const cli = standardCli(cleyeCli, pkg, () => process.argv.slice(2));
  await cli(
    {
      name: "agx-status",
      strictFlags: true,
      ignoreArgv: rejectPrototypeFlag,
      flags: {
        json: { type: Boolean, description: "emit status as JSON" },
        repo: {
          type: String,
          description:
            "any workspace or the main checkout of the repository (default: cwd)",
        },
        cwd: {
          type: String,
          description: "older name for --repo",
        },
      },
      help: {
        description:
          "Read-only agx status; poll every 60s. Refresh via agx doctor --json --refresh.",
      },
    },
    async (args) => {
      if (args.flags.json !== true) {
        process.stderr.write("Usage: agx-status --json [--repo DIR]\n");
        process.exitCode = 2;
        return;
      }
      await emit(args.flags.repo ?? args.flags.cwd ?? process.cwd());
    },
  );
}

const plain = plainInvocation(process.argv.slice(2));
if (plain !== null) await emit(plain.cwd ?? process.cwd());
else await parsedInvocation();

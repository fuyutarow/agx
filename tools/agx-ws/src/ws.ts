#!/usr/bin/env bun
import { writeSync } from "node:fs";
import { doctorOutput } from "@agx/shared/doctor-record.ts";
import { cli as cleyeCli, command } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import { enterStep, runAddCommand } from "#src/deadline.ts";
import packageJson from "#package.json" with { type: "json" };
import { gc, gcAll, remove, recordLanded } from "#src/workspace.ts";
import { add, refresh } from "#src/create.ts";
import { store } from "#src/store.ts";
import {
  LegacyConfigFound,
  StepFailed,
  type WorkspaceError,
  WorkspaceRefused,
} from "#src/errors.ts";
import { doctor as doctorWorkspaces, doctorSummaries } from "#src/doctor.ts";

import { checkState } from "#src/state-dir.ts";

if (process.argv[2] === "harvest" || process.argv[2] === "adopt") {
  process.stderr.write(
    `ws: unknown command "${process.argv[2]}"; use --help to list valid commands\n`,
  );
  process.exit(2);
}

if (
  process.argv[2] === "gc" &&
  process.argv
    .slice(3)
    .some((arg) => arg === "--legacy" || arg.startsWith("--legacy="))
) {
  process.stderr.write("ws: unknown option '--legacy'\n");
  process.exit(2);
}

await checkState();

const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, packageJson, cliArgv);

const failureExitCode = (error: WorkspaceError): number => {
  if (LegacyConfigFound.is(error)) return 2;
  return StepFailed.is(error) ? error.code : 1;
};

const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("ws: unknown option '--__proto__'\n");
    process.exit(2);
  }
};

const fail = (error: WorkspaceError): void => {
  writeSync(2, `ws: ${error.message}\n`);
  process.exitCode = failureExitCode(error);
};
/** A usage or outcome refusal that has no failure value behind it. */
const refused = (message: string): void => {
  fail(new WorkspaceRefused({ message }));
};

const repoFlag = {
  type: String,
  description:
    "any workspace or the main checkout of the repository (default: cwd)",
} as const;

const addCommand = command(
  {
    name: "add",
    parameters: ["<slug>"],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "The only workspace creator: create <repo>.ws/ws_<slug>, trust its mise.toml or .mise.toml, then run readiness commands from agx.toml [ws].ready.",
    },
    flags: {
      rev: {
        type: String,
        description: "parent revision (default: jj's own default)",
      },
      noFetch: {
        type: Boolean,
        description:
          "skip remote fetch and report the selected base as unfetched",
      },
      repo: repoFlag,
      json: {
        type: Boolean,
        description:
          "print a JSON workspace object; readiness output goes to stderr",
      },
      reuse: {
        type: Boolean,
        description:
          "return an already registered workspace without changing it",
      },
    },
  },
  async (argv) =>
    runAddCommand(async () => {
      const done = await add({
        slug: argv._.slug,
        rev: argv.flags.rev,
        noFetch: argv.flags.noFetch === true,
        repo: argv.flags.repo ?? process.cwd(),
        reuse: argv.flags.reuse === true,
        json: argv.flags.json === true,
      });
      if (done.isErr()) {
        enterStep("write failure diagnostic");
        await new Promise<void>((resolve) => {
          process.stderr.write(`ws: ${done.error.message}\n`, () => {
            resolve();
          });
        });
        process.exitCode = failureExitCode(done.error);
        return;
      }
      enterStep("write workspace result");
      if (argv.flags.json !== true && done.value.base !== undefined) {
        const base = done.value.base;
        process.stderr.write(
          `ws: base change_id=${base.change_id} commit_id=${base.commit_id} ref=${base.ref} fetch=${base.fetch}\n`,
        );
      }
      process.stderr.write(`ws: policy source: ${done.value.policy_source}\n`);
      await new Promise<void>((resolve) => {
        process.stdout.write(
          `${argv.flags.json === true ? JSON.stringify(done.value) : done.value.workspace}\n`,
          () => {
            resolve();
          },
        );
      });
    }),
);

const landedCommand = command(
  {
    name: "landed",
    parameters: ["<slug>", "<commit>"],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "Record that ws_<slug> landed as a commit reachable from trunk.",
    },
    flags: { repo: repoFlag },
  },
  async (argv) => {
    const done = await recordLanded({
      slug: argv._.slug,
      commit: argv._.commit,
      repo: argv.flags.repo ?? process.cwd(),
    });
    if (done.isErr()) {
      fail(done.error);
      return;
    }
    process.stdout.write(`landed\t${done.value}\n`);
  },
);

const rmCommand = command(
  {
    name: "rm",
    parameters: ["<slug>"],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "Forget and rip ws_<slug>. A change is landed if reachable from trunk or a remote bookmark, or if its content already landed on trunk, or a verified landed record still matches.",
    },
    flags: {
      repo: repoFlag,
      discardBroken: {
        type: Boolean,
        description:
          "save broken workspace working-copy differences to $AGX_STATE_DIR/ws-rm/<slug>-<UTC>-<UUID>.patch (default state dir: ~/.local/state/agx; XDG_STATE_HOME overrides ~/.local/state), then remove it",
      },
    },
  },
  async (argv) => {
    const done = await remove({
      slug: argv._.slug,
      repo: argv.flags.repo ?? process.cwd(),
      discardBroken: argv.flags.discardBroken === true,
    });
    if (done.isErr()) {
      fail(done.error);
      return;
    }
    process.stdout.write(`removed\t${done.value}\n`);
  },
);

const refreshCommand = command(
  {
    name: "refresh",
    parameters: ["<slug>"],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "Update ws_<slug> if jj reports it stale; do not run readiness commands or change sparse patterns.",
    },
    flags: { repo: repoFlag },
  },
  async (argv) => {
    const done = await refresh({
      slug: argv._.slug,
      repo: argv.flags.repo ?? process.cwd(),
    });
    if (done.isErr()) {
      fail(done.error);
      return;
    }
    process.stdout.write(`refreshed\t${done.value}\n`);
  },
);

const storeCommand = command(
  {
    name: "store",
    parameters: [],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "default: report; --apply stores. For each workspace whose runs all ended over 24 hours ago, or that no run used and nothing changed for 7 days, put every file into the workspace's commit, compare, and remove the folder. When the folder is gone already, only its record goes. A file that jj does not take keeps the folder, and so does an ignored one outside node_modules, __pycache__/*.pyc and [ws].regenerable. Print TSV: path, stored|due|kept, commit, how to get the folder back or why it stays. [ws].keep, live runs and working processes keep a workspace, as in gc.",
    },
    flags: {
      repo: repoFlag,
      apply: { type: Boolean, description: "store and remove the folders" },
      json: { type: Boolean, description: "emit the rows as one JSON array" },
      budgetSeconds: {
        type: Number,
        default: 600,
        description:
          "start no second workspace after this many seconds (1..86400)",
      },
      limit: {
        type: Number,
        description: "try at most this many workspaces (default: all)",
      },
      judgedOnly: {
        type: Boolean,
        description:
          "keep workspaces whose latest run nobody has judged, however old",
      },
    },
  },
  async (argv) => {
    const { budgetSeconds, limit = Number.MAX_SAFE_INTEGER } = argv.flags;
    if (
      !Number.isSafeInteger(budgetSeconds) ||
      budgetSeconds < 1 ||
      budgetSeconds > 86400
    ) {
      refused("--budget-seconds must be an integer from 1 to 86400");
      return;
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      refused("--limit must be a positive integer");
      return;
    }
    const done = await store({
      repo: argv.flags.repo ?? process.cwd(),
      apply: argv.flags.apply === true,
      budgetSeconds,
      limit,
      judgedOnly: argv.flags.judgedOnly === true,
    });
    if (done.isErr()) {
      fail(done.error);
      return;
    }
    process.stdout.write(
      argv.flags.json === true
        ? `${JSON.stringify(done.value)}\n`
        : done.value
            .map(
              (row) =>
                `${row.workspace}\t${row.verdict}\t${row.commit ?? "-"}\t${row.reason.replaceAll(/\s+/gu, " ")}\n`,
            )
            .join(""),
    );
  },
);

const gcCommand = command(
  {
    name: "gc",
    parameters: [],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        'default: report; --apply removes. A matching verified landed record also establishes landing. Shared reclaim grammar: tools/agx-worker/contract.md. Enumerate jj workspaces. Print TSV: path, kind, verdict, change id, age, reason. Exit 1 for failed collection or broken workspaces; refused repositories exit 2. Keep a workspace by setting `keep = ["ws_<name>"]` under `[ws]` in the main checkout root `agx.toml` (example: `keep = ["ws_reference"]`). Machine-local keep entries live under `[ws]` in `$XDG_CONFIG_HOME/agx/repos/<name>.toml`. agx ws add is the only creator.',
    },
    flags: {
      dryRun: { type: Boolean, description: "report only; remove nothing" },
      apply: {
        type: Boolean,
        description: "explicitly remove eligible workspaces",
      },
      json: {
        type: Boolean,
        description: "emit rows and authoritative verdict counts",
      },
      abandoned: {
        type: Boolean,
        description:
          "also collect workspaces whose runs all ended without acceptance over 24h ago",
      },
      all: {
        type: Boolean,
        description:
          "visit repositories discovered from creation state, all run records and L2 policy",
      },
      includeUnrecorded: {
        type: Boolean,
        description:
          "accepted for compatibility; no effect (a workspace without a run record is judged like any other)",
      },
      graceMinutes: {
        type: Number,
        description:
          "protect workspaces younger than this many minutes (default: 30; 0 disables)",
      },
      inventorySeconds: {
        type: Number,
        description:
          "limit untracked-file inventory to this many seconds per workspace (default: 10)",
      },
      inventoryBudgetSeconds: {
        type: Number,
        description:
          "limit total untracked-file inventory time per repository (default: 120 seconds)",
      },
      repoBudgetSeconds: {
        type: Number,
        description:
          "soft per-repository budget in seconds (default: 180); prelude and one candidate may overrun",
      },
      allBudgetSeconds: {
        type: Number,
        description:
          "soft --all run budget in seconds (default: 1500); the current repository may overrun",
      },
      repo: repoFlag,
    },
  },
  async (argv) => {
    const failGc = (error: WorkspaceError) => {
      fail(error);
      if (argv.flags.json === true)
        process.stdout.write(
          JSON.stringify({
            rows: [],
            counts: {},
            broken: [],
            complete: false,
          }) + "\n",
        );
    };
    if (argv.flags.apply === true && argv.flags.dryRun === true) {
      process.stderr.write("ws: --apply and --dry-run cannot be combined\n");
      process.exitCode = 2;
      return;
    }
    if (argv.flags.all === true && argv.flags.repo !== undefined) {
      refused("--all and --repo cannot be combined");
      return;
    }
    if (
      argv.flags.graceMinutes !== undefined &&
      (!Number.isSafeInteger(argv.flags.graceMinutes) ||
        argv.flags.graceMinutes < 0)
    ) {
      refused("--grace-minutes must be a non-negative integer");
      return;
    }
    if (
      argv.flags.inventorySeconds !== undefined &&
      (!Number.isSafeInteger(argv.flags.inventorySeconds) ||
        argv.flags.inventorySeconds < 1 ||
        argv.flags.inventorySeconds > 2_147_483)
    ) {
      refused("--inventory-seconds must be an integer from 1 to 2147483");
      return;
    }
    if (
      argv.flags.inventoryBudgetSeconds !== undefined &&
      (!Number.isSafeInteger(argv.flags.inventoryBudgetSeconds) ||
        argv.flags.inventoryBudgetSeconds < 1 ||
        argv.flags.inventoryBudgetSeconds > 86400)
    ) {
      refused("--inventory-budget-seconds must be an integer from 1 to 86400");
      return;
    }
    for (const [name, value] of [
      ["repo-budget-seconds", argv.flags.repoBudgetSeconds],
      ["all-budget-seconds", argv.flags.allBudgetSeconds],
    ] as const) {
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) || value < 1 || value > 86400)
      ) {
        refused(`--${name} must be an integer from 1 to 86400`);
        return;
      }
    }
    const journal: {
      signal?: "SIGTERM" | "SIGINT";
      removed: number;
      remaining: number;
    } = { removed: 0, remaining: 0 };
    const onTerm = () => {
      journal.signal ??= "SIGTERM";
    };
    const onInt = () => {
      journal.signal ??= "SIGINT";
    };
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
    const options = {
      dryRun: argv.flags.apply !== true,
      includeUnrecorded: argv.flags.includeUnrecorded === true,
      abandoned: argv.flags.abandoned === true,
      graceMinutes: argv.flags.graceMinutes ?? 30,
      inventorySeconds: argv.flags.inventorySeconds ?? 10,
      inventoryBudgetSeconds: argv.flags.inventoryBudgetSeconds ?? 120,
      repoBudgetSeconds: argv.flags.repoBudgetSeconds ?? 180,
      allBudgetSeconds: argv.flags.allBudgetSeconds ?? 1500,
      journal,
    };
    const done = await (
      argv.flags.all === true
        ? gcAll(options)
        : gc({ ...options, repo: argv.flags.repo ?? process.cwd() })
    ).finally(() => {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
    });
    if (done.isErr()) {
      if (journal.signal === undefined) {
        failGc(done.error);
        return;
      }
      fail(done.error);
      writeSync(
        2,
        `gc interrupted removed=${journal.removed} remaining=${journal.remaining}\n`,
      );
      if (argv.flags.json === true)
        process.stdout.write(
          JSON.stringify({
            rows: [],
            counts: {},
            broken: [],
            complete: false,
          }) + "\n",
        );
      process.exitCode = journal.signal === "SIGTERM" ? 143 : 130;
      return;
    }
    if (argv.flags.json === true) {
      const rows = done.value.lines.map((line) => line.split("\t"));
      process.stdout.write(
        JSON.stringify({
          rows,
          counts: done.value.counts,
          broken: done.value.broken,
          refused: done.value.refused ?? [],
          complete: done.value.complete,
          repositories: done.value.repositories,
          discovery: done.value.discovery,
        }) + "\n",
      );
    } else {
      if (done.value.discovery !== undefined)
        process.stdout.write(
          `discovery\t${JSON.stringify(done.value.discovery)}\n`,
        );
      for (const repo of (done.value.repositories ?? []).filter(
        (candidate) => candidate.status !== "refused",
      )) {
        const { total, unlanded, collectable } = repo.counts;
        process.stdout.write(
          `${repo.root}\trepo\t${repo.status}\t${repo.sources.join(",")}\t${JSON.stringify({ total, unlanded, collectable })}\n`,
        );
      }
      for (const line of done.value.lines) process.stdout.write(`${line}\n`);
    }
    if (done.value.failed.length > 0)
      refused(`could not collect: ${done.value.failed.join(", ")}`);
    if (done.value.broken.length > 0)
      refused(`broken workspaces: ${done.value.broken.join(", ")}`);
    if ((done.value.refused?.length ?? 0) > 0) process.exitCode = 2;
    if (journal.signal !== undefined) {
      writeSync(
        2,
        `gc interrupted removed=${journal.removed} remaining=${journal.remaining}\n`,
      );
      process.exitCode = journal.signal === "SIGTERM" ? 143 : 130;
    }
  },
);

const doctorCommand = command(
  {
    name: "doctor",
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: { description: "Read-only registered workspace inventory." },
    flags: {
      quiet: { type: Boolean, description: "suppress the findings summary" },
    },
  },
  async (argv) => {
    if (Object.hasOwn(process.env, "AGX_DOCTOR_QUIET")) {
      process.stderr.write(
        "agx ws doctor: AGX_DOCTOR_QUIET is no longer supported; use --quiet\n",
      );
      process.exitCode = 2;
      return;
    }
    const done = await doctorWorkspaces();
    if (done.isErr()) {
      fail(done.error);
      if (argv.flags.quiet !== true && !LegacyConfigFound.is(done.error))
        process.stderr.write("agx ws doctor: error\n");
      return;
    }
    const summaries = await doctorSummaries();
    if (summaries.isErr()) {
      fail(summaries.error);
      return;
    }
    for (const summary of summaries.value) {
      process.stdout.write(JSON.stringify(summary) + "\n");
      if (
        summary.oldest_unjudged_age_hours !== null &&
        summary.oldest_unjudged_age_hours > summary.unjudged_warn_hours
      )
        done.value.push(
          [
            "agx-ws",
            summary.repo,
            "runs",
            "unjudged-age",
            `judge returned runs older than ${summary.unjudged_warn_hours} hours`,
          ].join("\t"),
        );
    }
    const output = doctorOutput(done.value);
    if (output.isErr()) {
      fail(output.error);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(output.value);
    if (argv.flags.quiet !== true)
      process.stderr.write(`agx ws doctor: ${done.value.length} finding(s)\n`);
    process.exitCode = done.value.length === 0 ? 0 : 1;
  },
);

void cli({
  name: "agx-ws",
  version: packageJson.version,
  help: { description: "Create, inspect and collect repository workspaces." },
  strictFlags: true,
  ignoreArgv: rejectPrototypeFlag,
  commands: [
    addCommand,
    refreshCommand,
    landedCommand,
    rmCommand,
    storeCommand,
    gcCommand,
    doctorCommand,
  ],
});

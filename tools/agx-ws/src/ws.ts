#!/usr/bin/env bun
import { writeSync } from "node:fs";
import { doctorOutput } from "@agx/shared/doctor-record.ts";
import { cli as cleyeCli, command } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import { enterStep, runAddCommand } from "#src/deadline.ts";
import packageJson from "#package.json" with { type: "json" };
import { remove, recordLanded } from "#src/workspace.ts";
import { add, refresh } from "#src/create.ts";
import { store } from "#src/store.ts";
import {
  LegacyConfigFound,
  StepFailed,
  type WorkspaceError,
  WorkspaceRefused,
} from "#src/errors.ts";
import { doctorSummaries } from "#src/doctor.ts";

import { checkState } from "#src/state-dir.ts";

if (process.argv[2] === "harvest" || process.argv[2] === "adopt") {
  process.stderr.write(
    `ws: unknown command "${process.argv[2]}"; use --help to list valid commands\n`,
  );
  process.exit(2);
}

if (process.argv[2] === "gc") {
  process.stderr.write(
    'ws: unknown command "gc"; `agx ws store` stores finished workspaces\n',
  );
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
        "default: report; --apply stores. For each workspace whose runs all ended over 24 hours ago, or that no run used and nothing changed for 7 days, put every file into the workspace's commit, compare, and remove the folder. When the folder is gone already, only its record goes. A file that jj does not take keeps the folder, and so does an ignored one outside node_modules, __pycache__/*.pyc and [ws].regenerable. Print TSV: path, stored|due|kept, commit, how to get the folder back or why it stays. [ws].keep, live runs and working processes keep a workspace.",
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

const doctorCommand = command(
  {
    name: "doctor",
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
    help: {
      description:
        "Read-only run summaries of the registered repositories and the unjudged-age finding.",
    },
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
    const summaries = await doctorSummaries();
    if (summaries.isErr()) {
      fail(summaries.error);
      if (argv.flags.quiet !== true && !LegacyConfigFound.is(summaries.error))
        process.stderr.write("agx ws doctor: error\n");
      return;
    }
    const findings: string[] = [];
    for (const summary of summaries.value) {
      process.stdout.write(JSON.stringify(summary) + "\n");
      if (
        summary.oldest_unjudged_age_hours !== null &&
        summary.oldest_unjudged_age_hours > summary.unjudged_warn_hours
      )
        findings.push(
          [
            "agx-ws",
            summary.repo,
            "runs",
            "unjudged-age",
            `judge returned runs older than ${summary.unjudged_warn_hours} hours`,
          ].join("\t"),
        );
    }
    const output = doctorOutput(findings);
    if (output.isErr()) {
      fail(output.error);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(output.value);
    if (argv.flags.quiet !== true)
      process.stderr.write(`agx ws doctor: ${findings.length} finding(s)\n`);
    process.exitCode = findings.length === 0 ? 0 : 1;
  },
);

void cli({
  name: "agx-ws",
  version: packageJson.version,
  help: {
    description: "Create, inspect, store and remove repository workspaces.",
  },
  strictFlags: true,
  ignoreArgv: rejectPrototypeFlag,
  commands: [
    addCommand,
    refreshCommand,
    landedCommand,
    rmCommand,
    storeCommand,
    doctorCommand,
  ],
});

#!/usr/bin/env bun
import { Result } from "better-result";
import { errorMessage } from "@agx/shared/system.ts";
import { doctorOutput } from "@agx/shared/doctor-record.ts";
import { cli as cleyeCli, command } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import {
  collect,
  create,
  doctor as doctorTickets,
  list,
  TicketRefused,
  type TicketError,
} from "#src/tickets.ts";
import pkg from "#package.json" with { type: "json" };

import {
  ConfigInvalid,
  InspectionUnavailable,
} from "@agx/shared/agx-config.ts";
import { checkState } from "#src/state-dir.ts";

await checkState();
const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, pkg, cliArgv);

const fail = (error: TicketError): void => {
  const configuration =
    ConfigInvalid.is(error) || InspectionUnavailable.is(error);
  process.stderr.write(
    configuration ? `${error.message}\n` : `tkt: ${error.message}\n`,
  );
  process.exitCode = configuration ? 2 : 1;
};
async function show<T>(
  work: () => Promise<Result<T, TicketError>>,
  print: (value: T) => void,
  onFailure: () => void = () => {},
): Promise<void> {
  const ran = await Result.tryPromise({
    try: work,
    catch: (cause) => new TicketRefused({ message: errorMessage(cause) }),
  });
  const result = ran.isOk() ? ran.value : Result.err(ran.error);
  if (result.isErr()) {
    fail(result.error);
    onFailure();
    return;
  }
  print(result.value);
}
const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("tkt: unknown option '--__proto__'\n");
    process.exit(2);
  }
};
const repo = {
  type: String,
  description: "repository or workspace (default: cwd)",
} as const;
const lines = (items: string[]) => {
  for (const line of items) process.stdout.write(`${line}\n`);
};
const common = { strictFlags: true, ignoreArgv: rejectPrototypeFlag } as const;
const newCommand = command(
  {
    ...common,
    name: "new",
    parameters: ["<slug>"],
    help: {
      description:
        "Issue ticket files without overwriting. Templates use {{key}} or {{key:json}}.",
    },
    flags: {
      repo,
      from: {
        type: String,
        description: "template file (default: built-in schema 2 template)",
      },
      set: { type: [String], description: "template value k=v (repeatable)" },
      each: {
        type: String,
        description: "one ticket per nonblank line; slugs are <slug>-1, -2, …",
      },
    },
  },
  async (args) =>
    show(
      async () =>
        create({
          repo: args.flags.repo ?? process.cwd(),
          slug: args._.slug,
          from: args.flags.from,
          set: args.flags.set,
          each: args.flags.each,
        }),
      lines,
    ),
);
const lsCommand = command(
  {
    ...common,
    name: "ls",
    flags: { repo, json: { type: Boolean, description: "emit a JSON array" } },
    help: {
      description:
        "Derive ticket states and landing from agx and jj; stores nothing.",
    },
  },
  async (args) =>
    show(
      async () => list(args.flags.repo ?? process.cwd()),
      (rows) => {
        if (args.flags.json === true)
          process.stdout.write(`${JSON.stringify(rows)}\n`);
        else
          lines(
            rows.map(
              (row) =>
                `${row.state}\t${row.landed === null ? "unknown" : String(row.landed)}\t${row.path.replaceAll(/[\r\n\t]/gu, " ")}\t${row.reason.replaceAll(/\s+/gu, " ")}${row.volatile ? "; volatile path" : ""}`,
            ),
          );
      },
    ),
);
const gcCommand = command(
  {
    ...common,
    name: "gc",
    flags: {
      repo,
      dryRun: {
        type: Boolean,
        description: "list eligible paths without deleting",
      },
      apply: {
        type: Boolean,
        description: "explicitly remove eligible tickets",
      },
      json: { type: Boolean, description: "emit rows and counts as JSON" },
    },
    help: {
      description:
        "default: report; --apply removes. Shared reclaim grammar: tools/agx-worker/contract.md. Remove only accepted tickets with landed workspaces.",
    },
  },
  async (args) => {
    if (args.flags.apply === true && args.flags.dryRun === true) {
      process.stderr.write("tkt: --apply and --dry-run cannot be combined\n");
      process.exitCode = 2;
      return;
    }
    await show(
      async () =>
        collect(args.flags.repo ?? process.cwd(), args.flags.apply !== true),
      (items) => {
        if (args.flags.json === true) {
          const verdict =
            args.flags.apply !== true ? "would-collect" : "collected";
          process.stdout.write(
            JSON.stringify({
              rows: items.map((item) => item.split("\t")),
              counts: { [verdict]: items.length },
              broken: [],
              complete: true,
            }) + "\n",
          );
        } else lines(items);
      },
      () => {
        if (args.flags.json === true)
          process.stdout.write(
            JSON.stringify({
              rows: [],
              counts: {},
              broken: [],
              complete: false,
            }) + "\n",
          );
      },
    );
  },
);
const doctorCommand = command(
  {
    ...common,
    name: "doctor",
    help: { description: "Read-only registered ticket inventory." },
    flags: {
      quiet: { type: Boolean, description: "suppress the findings summary" },
    },
  },
  async (args) => {
    if (Object.hasOwn(process.env, "AGX_DOCTOR_QUIET")) {
      process.stderr.write(
        "agx-ticket doctor: AGX_DOCTOR_QUIET is no longer supported; use --quiet\n",
      );
      process.exitCode = 2;
      return;
    }
    await show(
      async () => doctorTickets(),
      (items) => {
        const output = doctorOutput(items);
        if (output.isErr()) {
          fail(output.error);
          process.exitCode = 2;
          return;
        }
        process.stdout.write(output.value);
        if (args.flags.quiet !== true)
          process.stderr.write(
            `agx-ticket doctor: ${items.length} finding(s)\n`,
          );
        process.exitCode = items.length === 0 ? 0 : 1;
      },
    );
  },
);
await cli({
  ...common,
  name: "agx-ticket",
  version: pkg.version,
  help: { description: "Create, inspect and collect project tickets." },
  commands: [newCommand, lsCommand, gcCommand, doctorCommand],
});

#!/usr/bin/env bun
import { Result } from "better-result";
import { errorMessage } from "@agx/shared/system.ts";
import { cli as cleyeCli } from "cleye";
import packageJson from "#package.json" with { type: "json" };
import { standardCli } from "@agx/shared/cli.ts";
import { classify } from "#src/classify.ts";

const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, packageJson, cliArgv);

async function main(): Promise<void> {
  const parsed = Result.try(() =>
    cli({
      name: "jex",
      parameters: ["[questions]", "[files...]"],
      flags: {
        request: {
          type: Boolean,
          description: "Print the request without sending it",
        },
      },
      strictFlags: true,
      help: {
        description:
          "Zero-shot multi-label yes/no classification over files through Jev. Input limit: 30000 bytes combined. Exit: 0 yes, 1 no/refuted, 2 usage, 3 unreachable, 4 cannot judge.",
      },
    }),
  );
  if (parsed.isErr()) {
    process.stderr.write(`jex: ${errorMessage(parsed.error.cause)}\n`);
    process.exitCode = 2;
    return;
  }
  const args = parsed.value;
  if (args._.questions === undefined || args._.files.length === 0) {
    process.stderr.write("jex: usage: jex [--request] Q FILE...\n");
    process.exitCode = 2;
    return;
  }
  process.exitCode = await classify(
    args._.questions,
    args._.files,
    args.flags.request === true,
  );
}
if (import.meta.main)
  await main().catch((error: unknown) => {
    process.stderr.write(`jex: ${errorMessage(error)}\n`);
    process.exitCode = 4;
  });

// What has passed, by the content of the tree. `check` records it and release:publish asks for it, so nobody receives a
// release that was not tested. A push does not ask: the tests take minutes, and push:check covers types and rules. The key
// is the content, not the commit: a new message keeps the pass, an edit loses it, and a file that failed under load is run
// again alone on the same content.
//
//   bun tools/passed.ts record          the last step of `check`: fmt:check, lint and every test file have passed
//   bun tools/passed.ts require <rev>   exit 1 unless the tree of <rev> has that record and the Test workflow passed on
//                                       macOS for that commit
import { join, resolve } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";

const root = resolve(import.meta.dir, "..");
const directory = join(root, ".agent-state/passed");
const Passed = z.object({
  complete: z.boolean(),
  files: z.array(z.string()),
  /** Failed at first and passed when run again: a pass names them, so a test that fails now and then stays visible. */
  retried: z.array(z.string()),
});
type Passed = z.output<typeof Passed>;

/** Hash of every path, type and content id of a revision; `@` takes in the working copy first. */
export function contentOf(revision: string): string {
  const listed = Bun.spawnSync(
    [
      "jj",
      "--no-pager",
      "--color=never",
      "file",
      "list",
      "-r",
      revision,
      "-T",
      'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  if (listed.exitCode !== 0 || listed.stdout.length === 0) {
    process.stderr.write(
      `cannot read the tree of ${revision}: ${listed.stderr.toString().trim()}\n`,
    );
    process.exit(2);
  }
  return new Bun.CryptoHasher("sha256").update(listed.stdout).digest("hex");
}

const pathOf = (content: string): string => join(directory, `${content}.json`);

export async function passedOf(content: string): Promise<Passed> {
  const file = Bun.file(pathOf(content));
  const parsed = (await file.exists())
    ? jsonOf(Passed).safeParse(await file.text())
    : undefined;
  return parsed?.success === true
    ? parsed.data
    : { complete: false, files: [], retried: [] };
}

export const writePassed = async (
  content: string,
  passed: Passed,
): Promise<void> => {
  await Bun.write(pathOf(content), `${JSON.stringify(passed, null, 2)}\n`);
};

/** Why the tree of a revision may not be handed over, or undefined when it may. */
export async function refusalOf(revision: string): Promise<string | undefined> {
  const { complete, retried } = await passedOf(contentOf(revision));
  if (!complete)
    return `the tree of ${revision} has no recorded pass; run \`mise run check\` on it (a second run takes only the files that failed)`;
  if (retried.length > 0)
    process.stdout.write(`passed only when run again: ${retried.join(", ")}\n`);
  return undefined;
}

const Runs = jsonOf(
  z.array(
    z.object({
      status: z.string(),
      conclusion: z.string(),
      databaseId: z.number(),
    }),
  ),
);

/** Why macOS users may not get this commit yet: the machine that releases runs Linux, so GitHub runs the tests there. */
export function macosRefusalOf(
  revision: string,
  read: (command: string[]) => string = output,
): string | undefined {
  const commit = read([
    "jj",
    "--no-pager",
    "log",
    "--no-graph",
    "-r",
    revision,
    "-T",
    "commit_id",
  ]).trim();
  const runs = Runs.safeParse(
    read([
      "gh",
      "run",
      "list",
      "--workflow",
      "test.yml",
      "--commit",
      commit,
      "--json",
      "status,conclusion,databaseId",
    ]),
  );
  if (!runs.success)
    return "cannot read the macOS test runs from GitHub; check `gh auth status`";
  if (runs.data.some((run) => run.conclusion === "success")) return undefined;
  const going = runs.data.find((run) => run.status !== "completed");
  if (going !== undefined)
    return `the macOS tests of ${commit.slice(0, 12)} are not done; wait with \`gh run watch ${going.databaseId} --exit-status\``;
  return runs.data.length === 0
    ? `the macOS tests have not run on ${commit.slice(0, 12)}; start them with \`gh workflow run test.yml --ref alpha\``
    : `the macOS tests of ${commit.slice(0, 12)} failed; see \`gh run view ${runs.data[0]?.databaseId} --log-failed\``;
}

function output(command: string[]): string {
  const ran = Bun.spawnSync(command, {
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000,
  });
  return ran.exitCode === 0 ? ran.stdout.toString() : "";
}

async function record(): Promise<string | undefined> {
  const content = contentOf("@");
  const passed = await passedOf(content);
  if (passed.files.length === 0)
    return "nothing recorded: the tree changed while the checks ran; run `mise run check` again";
  await writePassed(content, { ...passed, complete: true });
  process.stdout.write(`PASS ${content.slice(0, 12)} is recorded\n`);
  return undefined;
}

if (import.meta.main) {
  const [action, revision = "alpha"] = process.argv.slice(2);
  const refusal =
    action === "record"
      ? await record()
      : ((await refusalOf(revision)) ?? macosRefusalOf(revision));
  if (refusal !== undefined) process.stderr.write(`${refusal}\n`);
  process.exitCode = refusal === undefined ? 0 : 1;
}

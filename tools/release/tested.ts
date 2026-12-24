// Nobody receives a release that was not tested: release:publish goes on only when the Test workflow has passed for the very
// commit that it publishes, on macOS and Linux. It waits for a run that is going.
//
//   bun tools/release/tested.ts <rev>
import { jsonOf, z } from "@agx/shared/zod.ts";

const Runs = jsonOf(
  z.array(
    z.object({
      status: z.string(),
      conclusion: z.string(),
      databaseId: z.number(),
    }),
  ),
);

const passed = (run: { conclusion: string }): boolean =>
  run.conclusion === "success";

/** How long GitHub may take to list the run that a push started. */
const LISTED_WITHIN_MS = 60_000;

/** Why nobody may get this commit yet, or undefined when it may be released. */
export async function untestedReasonOf(
  revision: string,
  read: (command: string[]) => string = output,
  listedWithinMs = LISTED_WITHIN_MS,
): Promise<string | undefined> {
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
  const list = () =>
    Runs.safeParse(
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
  let runs = list();
  const deadline = performance.now() + listedWithinMs;
  while (runs.data?.length === 0 && performance.now() < deadline) {
    await Bun.sleep(5000);
    runs = list();
  }
  const going = runs.data?.find((run) => run.status !== "completed");
  if (going !== undefined && runs.data?.some(passed) !== true) {
    process.stdout.write(
      `waiting for the tests on GitHub: run ${going.databaseId}\n`,
    );
    read(["gh", "run", "watch", String(going.databaseId), "--interval", "10"]);
    runs = list();
  }
  if (!runs.success)
    return "cannot read the test runs from GitHub; check `gh auth status`";
  if (runs.data.some(passed)) return undefined;
  const unfinished = runs.data.find((run) => run.status !== "completed");
  if (unfinished !== undefined)
    return `the tests of ${commit.slice(0, 12)} are not done; wait with \`gh run watch ${unfinished.databaseId} --exit-status\``;
  return runs.data.length === 0
    ? `the tests have not run on ${commit.slice(0, 12)}; start them with \`gh workflow run test.yml --ref alpha\``
    : `the tests of ${commit.slice(0, 12)} failed; see \`gh run view ${runs.data[0]?.databaseId} --log-failed\``;
}

function output(command: string[]): string {
  const ran = Bun.spawnSync(command, {
    stdout: "pipe",
    stderr: "inherit",
    // A run of the tests ends within the 30 minutes of its jobs, after GitHub has found machines for them.
    timeout: 5_400_000,
  });
  return ran.exitCode === 0 ? ran.stdout.toString() : "";
}

if (import.meta.main) {
  const reason = await untestedReasonOf(process.argv[2] ?? "alpha");
  if (reason !== undefined) process.stderr.write(`${reason}\n`);
  process.exitCode = reason === undefined ? 0 : 1;
}

// Nobody receives a release that was not tested: release:publish goes on only when the Test workflow has passed on Linux and
// on macOS. It waits for jobs that are going.
//
// Linux must have passed for the release commit itself. GitHub often needs five minutes or more to find a macOS machine, so
// for macOS the commit before it counts too, when the release commit changes nothing but version numbers and the changelog:
// every push is tested, and that wait is usually over before anybody releases.
//
//   bun tools/release/tested.ts <rev>
import { jsonOf, z } from "@agx/shared/zod.ts";

const Runs = jsonOf(z.array(z.object({ databaseId: z.number() })));
const Jobs = jsonOf(
  z.object({
    jobs: z.array(
      z.object({
        name: z.string(),
        status: z.string(),
        conclusion: z.string(),
      }),
    ),
  }),
);
type Job = z.output<typeof Jobs>["jobs"][number];

/** How long GitHub may take to list the run that a push started. */
const LISTED_WITHIN_MS = 60_000;
/** The jobs of a run end within 30 minutes each, after GitHub has found machines for them. */
const DONE_WITHIN_MS = 5_400_000;
const POLL_MS = 10_000;
/** One question that GitHub does not answer says nothing; so long a silence does. */
const SILENT_MS_MAX = 300_000;

const RECORDS = /^(?:CHANGELOG\.md|(?:tools\/[\w-]+\/)?\.changes\/[^/]+)$/u;
const VERSIONED = /(?:^|\/)(?:package\.json|bun\.lock)$/u;
const VERSION_LINE = /^[-+]\s*"version": "\d+\.\d+\.\d+",?$/u;

/** Whether one file of a Git patch changes nothing but version numbers, or is the changelog or a record it consumes. */
function onlyVersionsIn(file: string): boolean {
  const [header = "", ...lines] = file.split("\n");
  const [, from = "", to] = /^a\/(\S+) b\/(\S+)$/u.exec(header) ?? [];
  if (from !== to) return false;
  if (RECORDS.test(from)) return true;
  const changed = lines.filter(
    (line) => /^[-+]/u.test(line) && !/^(?:---|\+\+\+) /u.test(line),
  );
  return (
    VERSIONED.test(from) &&
    changed.length > 0 &&
    changed.every((line) => VERSION_LINE.test(line))
  );
}

/** Whether a commit, as a Git patch, changes nothing but version numbers, the changelog and the records it consumes. */
export function onlyVersions(patch: string): boolean {
  const [start, ...files] = patch.split(/^diff --git /mu);
  return (
    start === "" &&
    files.length > 0 &&
    files.every((file) => onlyVersionsIn(file))
  );
}

type Read = (command: string[]) => string;
type Verdict = "passed" | "going" | "failed" | "none";

/** The runs of a commit's tests, each as its jobs; undefined when GitHub did not answer. */
function runsOf(commit: string, read: Read): Job[][] | undefined {
  const runs = Runs.safeParse(
    read(
      `gh run list --workflow test.yml --commit ${commit} --json databaseId`.split(
        " ",
      ),
    ),
  );
  if (!runs.success) return undefined;
  const all: Job[][] = [];
  for (const { databaseId } of runs.data) {
    const run = Jobs.safeParse(
      read(["gh", "run", "view", String(databaseId), "--json", "jobs"]),
    );
    if (!run.success) return undefined;
    all.push(run.data.jobs);
  }
  return all;
}

function verdictOf(system: string, runs: Job[][]): Verdict {
  const parts = runs
    .map((jobs) => jobs.filter((job) => job.name.startsWith(system)))
    .filter((jobs) => jobs.length > 0);
  // A run that waits for an older one to end is listed without jobs.
  if (parts.length === 0)
    return runs.some((jobs) => jobs.length === 0) ? "going" : "none";
  if (parts.some((jobs) => jobs.every((job) => job.conclusion === "success")))
    return "passed";
  return parts.some((jobs) => jobs.some((job) => job.status !== "completed"))
    ? "going"
    : "failed";
}

/** Why nobody may get this commit yet, or undefined when it may be released. */
export async function untestedReasonOf(
  revision: string,
  read: Read = output,
  {
    listedWithinMs = LISTED_WITHIN_MS,
    pollMs = POLL_MS,
    silentMsMax = SILENT_MS_MAX,
  } = {},
): Promise<string | undefined> {
  const idOf = (rev: string): string =>
    read(
      `jj --no-pager log --no-graph -r ${rev} -T commit_id`.split(" "),
    ).trim();
  const commit = idOf(revision);
  const short = commit.slice(0, 12);
  const before = onlyVersions(
    read(`jj --no-pager diff --git -r ${revision}`.split(" ")),
  )
    ? idOf(`${revision}-`)
    : undefined;
  const started = performance.now();
  let told = "";
  let answered = started;
  for (;;) {
    const own = runsOf(commit, read);
    const earlier = before === undefined ? [] : runsOf(before, read);
    const silent = own === undefined || earlier === undefined;
    if (silent && performance.now() - answered >= silentMsMax)
      return "cannot read the test runs from GitHub; check `gh auth status`";
    if (silent) {
      await Bun.sleep(pollMs);
      continue;
    }
    answered = performance.now();
    const verdicts = {
      ubuntu: verdictOf("ubuntu", own),
      macos: verdictOf("macos", [...own, ...earlier]),
    };
    const states = Object.values(verdicts);
    if (states.every((state) => state === "passed")) return undefined;
    const waited = performance.now() - started;
    const failed = Object.entries(verdicts).find(
      ([, state]) => state === "failed",
    );
    if (failed !== undefined)
      return `the tests of ${short} failed on ${failed[0]}; see \`gh run list --workflow test.yml --commit ${commit}\``;
    if (states.includes("none") && waited >= listedWithinMs)
      return `the tests have not run on ${short}; start them with \`gh workflow run test.yml --ref alpha\``;
    if (waited >= DONE_WITHIN_MS) return `the tests of ${short} are not done`;
    const now = `tests of ${short}: Linux ${verdicts.ubuntu}, macOS ${verdicts.macos}\n`;
    if (now !== told) process.stdout.write(now);
    told = now;
    await Bun.sleep(pollMs);
  }
}

function output(command: string[]): string {
  const ran = Bun.spawnSync(command, {
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000,
  });
  return ran.exitCode === 0 ? ran.stdout.toString() : "";
}

if (import.meta.main) {
  const reason = await untestedReasonOf(process.argv[2] ?? "alpha");
  if (reason !== undefined) process.stderr.write(`${reason}\n`);
  process.exitCode = reason === undefined ? 0 : 1;
}

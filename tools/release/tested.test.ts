import { expect, test } from "bun:test";
import { onlyVersions, untestedReasonOf } from "#tools/release/tested.ts";

const RELEASE = "0123456789abcdef0123456789abcdef01234567";
const BEFORE = "89abcdef0123456789abcdef0123456789abcdef";
const file = (path: string, ...lines: string[]) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,3 +1,3 @@",
    ...lines,
  ].join("\n");
const VERSIONS = [
  file(
    "tools/agx/package.json",
    ' "name": "agx",',
    '-  "version": "1.2.3",',
    '+  "version": "1.2.4",',
  ),
  file("bun.lock", '-      "version": "1.2.3",', '+      "version": "1.2.4",'),
  file("CHANGELOG.md", "+## 1.2.4", "+- Something changed."),
  file(".changes/something.md", "-bump: patch"),
].join("\n");

test.each([
  { change: "version numbers and the changelog", patch: VERSIONS, only: true },
  {
    change: "a source file too",
    patch: `${VERSIONS}\n${file("tools/agx/src/a.ts", "+x")}`,
    only: false,
  },
  {
    change: "a dependency",
    patch: file(
      "package.json",
      '-    "knip": "6.57.0",',
      '+    "knip": "6.58.0",',
    ),
    only: false,
  },
  {
    change: "a workflow",
    patch: file(".github/workflows/test.yml", "-on: push"),
    only: false,
  },
  { change: "nothing that could be read", patch: "", only: false },
])("a commit that changes $change", ({ patch, only }) => {
  expect(onlyVersions(patch)).toBe(only);
});

type State = "success" | "failure" | "going";
type Run = { ubuntu: State; macos: State };
const jobsOf = (run: Run) =>
  JSON.stringify({
    jobs: Object.entries(run).flatMap(([system, state]) =>
      [1, 2].map((part) => ({
        name: `${system}-latest --shard ${part}/2`,
        status: state === "going" && part === 2 ? "queued" : "completed",
        conclusion: state === "going" ? "" : state,
      })),
    ),
  });
/** GitHub and jj as the command sees them; `release` may change between two looks. */
const world =
  (release: Run[], before: Run[], patch = VERSIONS) =>
  (command: string[]): string => {
    const text = command.join(" ");
    if (text.includes("diff --git")) return patch;
    if (text.includes("-r alpha-")) return `${BEFORE}\n`;
    if (text.includes("-r alpha")) return `${RELEASE}\n`;
    const ids = (runs: Run[], from: number) =>
      JSON.stringify(runs.map((_, i) => ({ databaseId: from + i })));
    if (text.includes(RELEASE)) return ids(release, 100);
    if (text.includes(BEFORE)) return ids(before, 200);
    const id = Number(command[3]);
    const run = id >= 200 ? before[id - 200] : release[id - 100];
    return run === undefined ? "" : jobsOf(run);
  };
const both = (state: State): Run => ({ ubuntu: state, macos: state });
const quick = { listedWithinMs: 0, pollMs: 1, silentMsMax: 20 };

test.each([
  {
    state: "passed on both",
    release: [both("success")],
    before: [],
    refusal: "may be released",
  },
  {
    state: "passed after a failed run",
    release: [both("failure"), both("success")],
    before: [],
    refusal: "may be released",
  },
  {
    state: "waits for macOS, which passed the commit before",
    release: [{ ubuntu: "success", macos: "going" }],
    before: [both("success")],
    refusal: "may be released",
  },
  {
    state: "failed on macOS",
    release: [{ ubuntu: "success", macos: "failure" }],
    before: [],
    refusal: "failed on macos",
  },
  {
    state: "failed on Linux, which passed the commit before",
    release: [{ ubuntu: "failure", macos: "success" }],
    before: [both("success")],
    refusal: "failed on ubuntu",
  },
  {
    state: "has no run",
    release: [],
    before: [both("success")],
    refusal: "have not run on 0123456789ab",
  },
] satisfies {
  state: string;
  release: Run[];
  before: Run[];
  refusal: string;
}[])("a release that $state", async ({ release, before, refusal }) => {
  const answer = await untestedReasonOf("alpha", world(release, before), quick);
  expect(answer ?? "may be released").toContain(refusal);
});

test("the commit before does not count when the release commit changes code", async () => {
  const patch = file("tools/agx/src/a.ts", "+x");
  const release: Run[] = [{ ubuntu: "success", macos: "failure" }];
  const answer = await untestedReasonOf(
    "alpha",
    world(release, [both("success")], patch),
    quick,
  );
  expect(answer).toContain("failed on macos");
});

test("a release waits for jobs that are going and takes their result", async () => {
  const release = [both("going")];
  const answered = untestedReasonOf("alpha", world(release, []), quick);
  await Bun.sleep(20);
  release[0] = both("success");
  expect(await answered).toBeUndefined();
});

test("no answer from GitHub refuses the release", async () => {
  expect(await untestedReasonOf("alpha", () => "", quick)).toContain(
    "cannot read",
  );
});

test("a question that GitHub does not answer is asked again; a long silence is refused", async () => {
  const github = world([both("success")], []);
  let asked = 0;
  const unsteady = (command: string[]): string => {
    if (command[0] !== "gh") return github(command);
    asked++;
    return asked === 1 ? "" : github(command);
  };
  expect(await untestedReasonOf("alpha", unsteady, quick)).toBeUndefined();
  expect(
    await untestedReasonOf(
      "alpha",
      (command) => (command[0] === "gh" ? "" : github(command)),
      quick,
    ),
  ).toContain("cannot read the test runs");
});

test("a run that is listed and has no jobs yet is waited for", async () => {
  const github = world([both("success")], []);
  let looked = 0;
  const queued = (command: string[]): string => {
    if (command.join(" ").startsWith("gh run view") && ++looked === 1)
      return '{"jobs":[]}';
    return github(command);
  };
  expect(await untestedReasonOf("alpha", queued, quick)).toBeUndefined();
  expect(looked).toBeGreaterThan(1);
});

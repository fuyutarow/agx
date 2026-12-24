import { expect, test } from "bun:test";
import { macosRefusalOf } from "#tools/passed.ts";

const commit = "0123456789abcdef0123456789abcdef01234567";
const run = (status: string, conclusion: string, databaseId: number) => ({
  status,
  conclusion,
  databaseId,
});

test.each([
  {
    state: "no run",
    runs: JSON.stringify([]),
    refusal: "have not run on 0123456789ab",
  },
  {
    state: "a run in progress",
    runs: JSON.stringify([run("in_progress", "", 7)]),
    refusal: "gh run watch 7",
  },
  {
    state: "a failed run",
    runs: JSON.stringify([run("completed", "failure", 8)]),
    refusal: "gh run view 8",
  },
  {
    state: "a failed run and a newer one in progress",
    runs: JSON.stringify([
      run("queued", "", 9),
      run("completed", "failure", 8),
    ]),
    refusal: "gh run watch 9",
  },
  {
    state: "a passed run after a failed one",
    runs: JSON.stringify([
      run("completed", "success", 9),
      run("completed", "failure", 8),
    ]),
    refusal: "may be released",
  },
  { state: "no answer from GitHub", runs: "", refusal: "cannot read" },
])("a release with $state on macOS", ({ runs, refusal }) => {
  const asked: string[][] = [];
  const answer = macosRefusalOf("alpha", (command) => {
    asked.push(command);
    return command[0] === "jj" ? `${commit}\n` : runs;
  });
  expect(answer ?? "may be released").toContain(refusal);
  expect(asked[1]).toContain(commit);
});

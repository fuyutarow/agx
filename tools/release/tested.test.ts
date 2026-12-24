import { expect, test } from "bun:test";
import { untestedReasonOf } from "#tools/release/tested.ts";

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
])("a release with $state", async ({ runs, refusal }) => {
  const asked: string[][] = [];
  const read = (command: string[]) => {
    asked.push(command);
    return command[0] === "jj" ? `${commit}\n` : runs;
  };
  const answer = await untestedReasonOf("alpha", read, 0);
  expect(answer ?? "may be released").toContain(refusal);
  expect(asked[1]).toContain(commit);
});

test("a release waits for the run that is going and then takes its result", async () => {
  let watched = false;
  const answer = await untestedReasonOf("alpha", (command) => {
    if (command[0] === "jj") return `${commit}\n`;
    if (command[2] === "watch") watched = true;
    return JSON.stringify([
      watched ? run("completed", "success", 7) : run("in_progress", "", 7),
    ]);
  });
  expect(answer).toBeUndefined();
  expect(watched).toBe(true);
});

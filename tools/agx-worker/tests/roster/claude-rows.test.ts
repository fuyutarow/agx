import { join } from "node:path";
import { expect, test } from "bun:test";
import { loadRoster } from "#src/roster/load.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

test("haiku, sonnet and opus rows can be compared: every effort, one reading date, no missing measurement", async () => {
  const roster = await loadRoster({
    policyPath: join(
      REPO_ROOT,
      "tools/agx-worker/src/roster/policy.example.toml",
    ),
  });
  expect(roster.isOk()).toBe(true);
  if (roster.isErr()) return;
  const rows = roster.value.catalogRows.filter((row) =>
    /^claude-(?:haiku|sonnet|opus)-/u.test(row.model),
  );
  expect(new Set(rows.map((row) => row.score_as_of)).size).toBe(1);
  for (const family of ["haiku", "sonnet", "opus"])
    expect(
      rows
        .filter((row) => row.id.startsWith(`${family}-`))
        .map((row) => row.effort),
    ).toStrictEqual([...EFFORTS]);
  for (const row of rows)
    for (const value of [
      row.aa_time_per_task_s,
      row.price_in,
      row.price_out,
      row.tb4,
    ])
      expect(value ?? 0, row.id).toBeGreaterThan(0);
});

test("the sonnet and opus rows start Sonnet 5.6 and Opus 5.6", async () => {
  const roster = await loadRoster({
    policyPath: join(
      REPO_ROOT,
      "tools/agx-worker/src/roster/policy.example.toml",
    ),
  });
  expect(roster.isOk()).toBe(true);
  if (roster.isErr()) return;
  const model = (id: string) =>
    roster.value.catalogRows.find((row) => row.id === id)?.model;
  expect(model("sonnet-high")).toBe("claude-sonnet-5-6");
  expect(model("opus-medium")).toBe("claude-opus-5-6");
});

import { expect, test } from "bun:test";
import { timeboxLineageRefusal } from "#src/next/timebox-lineage.ts";

/** The reason rule 3 gives for a lineage whose last run continues the given parent, and whether the middle run is a timeout continuation. */
async function lineageReason(parent: string | null, middle: boolean) {
  const runs = [
    { id: "first", outcome: "timeout", continues: null },
    { id: "sibling", outcome: "timeout", continues: "first" },
    { id: "middle", outcome: "ok", continues: middle ? "first" : null },
    { id: "last", outcome: "timeout", continues: parent },
  ];
  return timeboxLineageRefusal(
    runs,
    "last",
    {
      schema: 2,
      writes: [],
      outcome: "fixture",
      verify: [],
      capabilities: [],
      proposition: { id: "P", claim: "fixture", refuted_by: "fixture" },
    },
    "",
    "/unused-state",
  );
}

test.each([
  { name: "independent timeouts", parent: null, middle: false },
  { name: "cycle without a second timeout", parent: "last", middle: false },
])("dispatch contract: rule 3 counts $name", async ({ parent, middle }) => {
  const reason = await lineageReason(parent, middle);
  expect(reason).toBeUndefined();
});

test.each([
  { name: "two ancestral timeouts", parent: "first", middle: false },
  { name: "non-timeout between timeouts", parent: "middle", middle: true },
])("dispatch contract: rule 3 counts $name", async ({ parent, middle }) => {
  const reason = await lineageReason(parent, middle);
  expect(reason).toContain("last, first");
  expect(reason).not.toContain("sibling");
});

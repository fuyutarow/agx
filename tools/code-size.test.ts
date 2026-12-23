import { expect, test } from "bun:test";
import { placement, rawSchema } from "#tools/code-size.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";

test("places representative paths in each group", () => {
  expect(
    placement({ path: "tools/agx/src/main.ts", isTest: false }),
  ).toStrictEqual({
    group: 0,
    row: "agx",
  });
  expect(
    placement({ path: "tools/agx/tests/main.test.ts", isTest: true }),
  ).toStrictEqual({ group: 1, row: "agx" });
  expect(
    placement({ path: "tools/release/build.ts", isTest: false }),
  ).toStrictEqual({
    group: 2,
    row: "release",
  });
  expect(placement({ path: "docs/example.ts", isTest: false })).toStrictEqual({
    group: 3,
    row: "docs",
  });
});

test("live report reconciles and classifies every path", async () => {
  const child = Bun.spawn(["mise", "run", "loc", "--", "--json"], {
    cwd: import.meta.dir + "/..",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, stderr).toBe(0);
  const schema = z.object({
    unclassified: z.array(z.unknown()),
    composition: z.object({
      total: z.number(),
      reconciled: z.boolean(),
      groups: z.array(z.object({ code: z.number() })),
    }),
    rawLanguageSummary: rawSchema,
  });
  const parsed = jsonOf(schema).safeParse(stdout);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const result = parsed.data;
  expect(result.unclassified).toStrictEqual([]);
  expect(result.composition.reconciled).toBe(true);
  expect(
    result.composition.groups.reduce((sum, group) => sum + group.code, 0),
  ).toBe(result.composition.total);
  const rawCode = ["TypeScript", "TSX"].reduce(
    (sum, name) => sum + (result.rawLanguageSummary[name]?.code ?? 0),
    0,
  );
  expect(result.composition.total).toBe(rawCode);
}, 70000);

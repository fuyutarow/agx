import { expect, test } from "bun:test";
import { filesOf, placement } from "#tools/code-size.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";

test.each([
  ["tools/agx/src/main.ts", "製品コード", "agx"],
  ["tools/agx/tests/main.test.ts", "テスト", "agx"],
  ["tools/release/build.ts", "開発・検証の道具", "release"],
  ["tools/code-size.ts", "開発・検証の道具", "tools"],
  ["docs/example.ts", "その他", "docs"],
  ["README.md", "その他", "root"],
] as const)("%s is counted in %s, %s", (path, group, row) => {
  expect(placement(path)).toStrictEqual({ group, row });
});

test("an answer of another shape is refused", () => {
  expect(filesOf('{"TypeScript":{}}').isErr()).toBe(true);
});

test("the report counts this repository, each file once, without the shared copies", async () => {
  const child = Bun.spawn(["mise", "run", "loc", "--", "--json"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, stderr).toBe(0);
  const parsed = jsonOf(
    z.object({
      code: z.number(),
      files: z.array(z.object({ path: z.string(), code: z.number() })),
    }),
  ).safeParse(stdout);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const { code, files } = parsed.data;
  const paths = files.map(({ path }) => path);
  expect(new Set(paths).size).toBe(paths.length);
  expect(paths).toContain("tools/code-size.ts");
  expect(paths.filter((path) => path.startsWith("."))).toStrictEqual([]);
  expect(files.reduce((sum, file) => sum + file.code, 0)).toBe(code);
});

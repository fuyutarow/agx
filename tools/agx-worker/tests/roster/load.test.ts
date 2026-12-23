import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { loadRoster } from "#src/roster/load.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";

const catalogPath = join(import.meta.dir, "../../src/roster/catalog.toml");
const examplePath = join(
  import.meta.dir,
  "../../src/roster/policy.example.toml",
);
const tempDirs: string[] = [];

async function withPolicy(contents: string) {
  const directory = await mkdtemp(join(tmpdir(), "agx-roster-test-"));
  tempDirs.push(directory);
  const policyPath = join(directory, "agx.toml");
  await writeFile(policyPath, contents, "utf8");
  return loadRoster({ catalogPath, policyPath });
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("roster loader", () => {
  test("default may be omitted and is omitted from JSON", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(example);
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      const serialized = jsonOf(z.record(z.string(), z.unknown())).safeParse(
        JSON.stringify(result.value.roster),
      );
      expect(serialized.success).toBe(true);
      if (serialized.success)
        expect(serialized.data).not.toHaveProperty("default");
    }
  });

  test("exclude removes a catalog row", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(
      example.replace("exclude = []", 'exclude = ["luna-low"]'),
    );
    expect(result.isOk()).toBe(true);
    if (result.isOk())
      expect(
        result.value.roster.choice.some((row) => row.id === "luna-low"),
      ).toBe(false);
  });

  test("unknown policy keys are rejected", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(
      example.replace("[route]\n", "[route]\nunknown = true\n"),
    );
    expect(result.isOk()).toBe(false);
  });

  test("missing policy schema is rejected", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(example.replace("schema = 1\n", ""));
    expect(result.isOk()).toBe(false);
  });

  test("the shipped policy example sets no route default", async () => {
    const example = await readFile(examplePath, "utf8");
    expect(example).not.toMatch(/^default\s*=/mu);
    const result = await withPolicy(example);
    expect(result.isOk()).toBe(true);
    if (result.isOk())
      expect(Object.hasOwn(result.value.roster, "default")).toBe(false);
  });

  test.each(['"luna-high"', '"missing-row"', '""'])(
    "a policy that still sets route.default = %s is rejected as removed",
    async (value) => {
      const example = await readFile(examplePath, "utf8");
      const result = await withPolicy(
        example.replace("[route]\n", `[route]\ndefault = ${value}\n`),
      );
      expect(result.isOk()).toBe(false);
      if (result.isErr())
        expect(result.error.message).toContain("route.default was removed");
    },
  );

  test("policy cannot change a catalog price", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(
      example.replace("[route]\n", "[route]\nprice_in = 999\n"),
    );
    expect(result.isOk()).toBe(false);
  });

  test("a user allow of claude loads without any default", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(
      example.replace(
        'allow = ["codex", "claude-session"]',
        'allow = ["claude-session"]',
      ),
    );
    expect(result.isOk()).toBe(true);
    if (result.isOk())
      expect(result.value.roster.auto.routes).toStrictEqual(["claude-session"]);
  });

  test("excluding a row removes it without a default to repair", async () => {
    const example = await readFile(examplePath, "utf8");
    const result = await withPolicy(
      example.replace("exclude = []", 'exclude = ["luna-high"]'),
    );
    expect(result.isOk()).toBe(true);
    if (result.isOk())
      expect(
        result.value.roster.choice.some((row) => row.id === "luna-high"),
      ).toBe(false);
  });
});

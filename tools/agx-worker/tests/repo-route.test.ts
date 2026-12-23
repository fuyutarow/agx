import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { loadRoster } from "#src/roster/load.ts";
import { routeFilterLabel } from "#src/roster/index.ts";

const catalogPath = join(import.meta.dir, "../src/roster/catalog.toml");
const examplePath = join(import.meta.dir, "../src/roster/policy.example.toml");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map(async (directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
  );
});

/** A git repository with an untracked agx.toml; the loader reads the working copy then. */
async function repoWith(repoToml: string | undefined): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agx-repo-route-"));
  tempDirs.push(directory);
  const init = Bun.spawn(["git", "init", "-q", directory], {
    stdout: "ignore",
    stderr: "pipe",
    timeout: 120_000,
  });
  expect(await init.exited).toBe(0);
  if (repoToml !== undefined)
    await writeFile(join(directory, "agx.toml"), repoToml, "utf8");
  return directory;
}

/** The user policy: the shipped example. */
async function userPolicy(): Promise<string> {
  const example = await readFile(examplePath, "utf8");
  const directory = await mkdtemp(join(tmpdir(), "agx-user-policy-"));
  tempDirs.push(directory);
  const policyPath = join(directory, "agx.toml");
  await writeFile(policyPath, example, "utf8");
  return policyPath;
}

const CLAUDE_ROW = "haiku-low";

describe("repository [route] override", () => {
  test("repo A with [route] yields the repo routes", async () => {
    const policyPath = await userPolicy();
    const repoRoot = await repoWith(
      `schema = 1\n[route]\nallow = ["claude-session"]\n`,
    );
    const loaded = await loadRoster({ catalogPath, policyPath, repoRoot });
    expect(loaded.isOk()).toBe(true);
    if (loaded.isErr()) return;
    expect(loaded.value.roster.auto.routes).toStrictEqual(["claude-session"]);
    expect(Object.hasOwn(loaded.value.roster, "default")).toBe(false);
    expect(routeFilterLabel(loaded.value.roster.auto)).toBe(
      'routes=["claude-session"]',
    );
  });

  test("keys the repo does not declare stay user-global", async () => {
    const policyPath = await userPolicy();
    const repoRoot = await repoWith(
      `schema = 1\n[route]\nallow = ["claude-session"]\n`,
    );
    const loaded = await loadRoster({ catalogPath, policyPath, repoRoot });
    const user = await loadRoster({
      catalogPath,
      policyPath,
      repoRoot: await repoWith("schema = 1\n"),
    });
    expect(loaded.isOk() && user.isOk()).toBe(true);
    if (loaded.isErr() || user.isErr()) return;
    expect(loaded.value.roster.auto.on_window_exhausted).toStrictEqual(
      user.value.roster.auto.on_window_exhausted,
    );
  });

  test("repo B without [route] keeps the user policy routes", async () => {
    const policyPath = await userPolicy();
    const repoRoot = await repoWith("schema = 1\n");
    const loaded = await loadRoster({ catalogPath, policyPath, repoRoot });
    const user = await loadRoster({ catalogPath, policyPath });
    expect(loaded.isOk() && user.isOk()).toBe(true);
    if (loaded.isErr() || user.isErr()) return;
    expect(user.value.roster.auto.routes).not.toStrictEqual(["claude-session"]);
    expect(loaded.value.roster.auto.routes).toStrictEqual(
      user.value.roster.auto.routes,
    );
    expect(Object.hasOwn(loaded.value.roster, "default")).toBe(false);
  });

  test("the override of one repo does not leak into another", async () => {
    const policyPath = await userPolicy();
    const repoA = await repoWith(
      `schema = 1\n[route]\nallow = ["claude-session"]\n`,
    );
    const repoB = await repoWith("schema = 1\n");
    const a = await loadRoster({ catalogPath, policyPath, repoRoot: repoA });
    const b = await loadRoster({ catalogPath, policyPath, repoRoot: repoB });
    const user = await loadRoster({ catalogPath, policyPath });
    expect(a.isOk() && a.value.roster.auto.routes).toStrictEqual([
      "claude-session",
    ]);
    expect(user.isOk() && user.value.roster.auto.routes).not.toStrictEqual([
      "claude-session",
    ]);
    expect(b.isOk() && b.value.roster.auto.routes).toStrictEqual(
      user.isOk() && user.value.roster.auto.routes,
    );
  });

  test.each([`"${CLAUDE_ROW}"`, '""'])(
    "a repo [route] that sets default = %s is rejected as removed, naming the repo agx.toml",
    async (value) => {
      const policyPath = await userPolicy();
      const repoRoot = await repoWith(
        `schema = 1\n[route]\ndefault = ${value}\n`,
      );
      const loaded = await loadRoster({ catalogPath, policyPath, repoRoot });
      expect(loaded.isOk()).toBe(false);
      if (loaded.isErr()) {
        expect(loaded.error.message).toContain("route.default was removed");
        expect(loaded.error.message).toContain(join(repoRoot, "agx.toml"));
      }
    },
  );

  test.each([
    ['schema = 1\n[route]\nallow = ["gemini"]\n', "route.allow"],
    [
      'schema = 1\n[route]\nexclude = ["luna-low"]\n',
      "route.exclude: unknown key",
    ],
    ["schema = 1\nbogus = 1\n", "bogus: unknown key"],
    ["schema = 1\n[ws]\nbogus = 1\n", "ws.bogus: unknown key"],
  ])(
    "an invalid repo agx.toml is rejected before any effect: %j",
    async (text, message) => {
      const policyPath = await userPolicy();
      const repoRoot = await repoWith(text);
      const loaded = await loadRoster({ catalogPath, policyPath, repoRoot });
      expect(loaded.isOk()).toBe(false);
      if (loaded.isErr()) {
        expect(loaded.error.message).toContain(message);
        expect(loaded.error.message).toContain(join(repoRoot, "agx.toml"));
      }
    },
  );
});

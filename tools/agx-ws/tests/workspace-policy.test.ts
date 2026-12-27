// trunk marker, untracked content and the shared [ws] policy. Split from workspace.test.ts so that the gate runs the parts side by side.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { mkdir, unlink } from "node:fs/promises";
import {
  scratch,
  localPolicyFiles,
  bin,
  baseEnv,
  ws,
  jj,
  pushBookmark,
  repo,
  wsDir,
} from "#tests/workspace-fixture.ts";

const writeL2 = async (path: string, name: string, policy: string) => {
  const directory = join(scratch, "config", "agx", "repos");
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, `${name}.toml`);
  await Bun.write(
    configPath,
    `schema = 1\nroot = ${JSON.stringify(path)}\n[ws]\n${policy}`,
  );
  localPolicyFiles.push(configPath);
};

describe("workspace contract: trunk marker", () => {
  test("creates from alpha@origin when its git copy is behind local alpha", async () => {
    const path = await repo(undefined, false);
    const remote = await pushBookmark(path, "alpha");
    expect(
      (
        await jj(
          ["config", "set", "--repo", 'revset-aliases."trunk()"', "alpha"],
          path,
        )
      ).code,
    ).toBe(0);
    const origin = await jj(
      ["log", "--no-graph", "-r", "alpha@origin", "-T", "commit_id"],
      path,
    );
    expect(origin.code, origin.err).toBe(0);
    const exported = await jj(["git", "export"], path);
    expect(exported.code, exported.err).toBe(0);
    const remoteWriter = join(scratch, "remote-alpha-writer");
    const cloned = await jj(["git", "clone", remote, remoteWriter], scratch);
    expect(cloned.code, cloned.err).toBe(0);
    expect((await jj(["new", "alpha"], remoteWriter)).code).toBe(0);
    await Bun.write(join(remoteWriter, "ahead.txt"), "remote alpha is ahead\n");
    expect(
      (await jj(["commit", "-m", "advance remote alpha"], remoteWriter)).code,
    ).toBe(0);
    expect(
      (await jj(["bookmark", "set", "alpha", "-r", "@-"], remoteWriter)).code,
    ).toBe(0);
    const pushed = await jj(
      ["git", "push", "--remote", "origin", "--bookmark", "alpha"],
      remoteWriter,
    );
    expect(pushed.code, pushed.err).toBe(0);
    const fetched = await jj(["git", "fetch", "--remote", "origin"], path);
    expect(fetched.code, fetched.err).toBe(0);
    const [local, gitCopy, remoteNow] = await Promise.all([
      jj(["log", "--no-graph", "-r", "alpha", "-T", "commit_id"], path),
      jj(["log", "--no-graph", "-r", "alpha@git", "-T", "commit_id"], path),
      jj(["log", "--no-graph", "-r", "alpha@origin", "-T", "commit_id"], path),
    ]);
    expect(local.code, local.err).toBe(0);
    expect(gitCopy.code, gitCopy.err).toBe(0);
    expect(remoteNow.code, remoteNow.err).toBe(0);
    expect(gitCopy.out.trim()).toBe(origin.out.trim());
    expect(local.out.trim()).toBe(remoteNow.out.trim());
    expect(gitCopy.out.trim()).not.toBe(remoteNow.out.trim());

    const added = await ws(["add", "trunk-marker"], path);
    expect(added.code, added.err).toBe(0);
    expect(added.err).toContain("ws: warning:");
    expect(added.err).toContain("alpha@git");

    const workspaceBase = await jj(
      ["log", "--no-graph", "-r", "@-", "-T", "commit_id"],
      wsDir(path, "trunk-marker"),
    );
    expect(workspaceBase.code, workspaceBase.err).toBe(0);
    expect(workspaceBase.out.trim()).toBe(remoteNow.out.trim());
    expect(workspaceBase.out.trim()).not.toBe(gitCopy.out.trim());
  });
});

describe("ws contract: shared agx.toml [ws] policy", () => {
  for (const source of ["L1", "L2 ready override and keep union"]) {
    // Both policy cases measured over 5 seconds across workspace subprocesses.
    test(`${source}: add and rm use the shared policy`, async () => {
      const l1 =
        source === "L1"
          ? 'trunk = "main"\nready = ["printf chosen-ready"]\nkeep = ["ws_safe"]\n'
          : 'trunk = "main"\nready = ["printf wrong-ready"]\nkeep = ["ws_other"]\n';
      const path = await repo(l1);
      if (source === "L2 ready override and keep union")
        await writeL2(
          path,
          "shared-policy-l2",
          'ready = ["printf chosen-ready"]\nkeep = ["ws_safe"]\n',
        );

      const added = await ws(["add", "safe"], path);
      expect(added.code, added.err).toBe(0);
      expect(added.out).toContain("chosen-ready");
      expect(added.out).not.toContain("wrong-ready");
      const tracked = await jj(["file", "list"], path);
      expect(tracked.code, tracked.err).toBe(0);
      expect(tracked.out).toContain("agx.toml");
      expect(tracked.out).not.toContain(".ws.toml");

      const safe = wsDir(path, "safe");
      await Bun.write(
        join(safe, "agx.toml"),
        'schema = 1\n[ws]\ntrunk = "wrong-checkout"\nkeep = []\n',
      );
      const refused = await ws(["rm", "safe"], safe);
      expect(refused.code, refused.err).toBe(1);
      expect(refused.err).toContain("declared in [ws].keep");
      expect(existsSync(safe)).toBe(true);
    });
  }

  test("rejects invalid L2 policy instead of using L1", async () => {
    const path = await repo('trunk = "main"\n');
    expect((await ws(["add", "safe"], path)).code).toBe(0);
    const directory = join(scratch, "config", "agx", "repos");
    await mkdir(directory, { recursive: true });
    const policyPath = join(
      directory,
      `invalid-${path.split("/").at(-2)}.toml`,
    );
    await Bun.write(
      policyPath,
      `schema = 1\nroot = ${JSON.stringify(path)}\n[ws]\nkeep = "invalid"\n`,
    );
    await using _cleanup = {
      [Symbol.asyncDispose]: async () => unlink(policyPath),
    };
    for (const args of [
      ["add", "other"],
      ["rm", "safe"],
    ]) {
      const result = await ws(args, path);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain(policyPath);
    }
    const doctor = await ws(["doctor"], path);
    expect(doctor.code, doctor.err).toBe(1);
    expect(doctor.err).toContain(policyPath);
    expect(existsSync(wsDir(path, "safe"))).toBe(true);
  });
});

test("ws contract: ws add runs every declared ready command in order", async () => {
  const path = await repo(
    'trunk = "main"\nready = ["mkdir -p node_modules/neverthrow && printf installed > node_modules/neverthrow/.ready", "test -s node_modules/neverthrow/.ready && printf verified > ready-order.txt"]\n',
  );
  const added = await ws(["add", "ready-order"], path);
  expect(added.code, added.err).toBe(0);
  const dir = wsDir(path, "ready-order");
  expect(
    await Bun.file(join(dir, "node_modules/neverthrow/.ready")).text(),
  ).toBe("installed");
  expect(await Bun.file(join(dir, "ready-order.txt")).text()).toBe("verified");
  expect(added.err).toContain(
    "ws: ready: will run 1/2: mkdir -p node_modules/neverthrow && printf installed > node_modules/neverthrow/.ready",
  );
  expect(added.err).toContain(
    "ws: ready: will run 2/2: test -s node_modules/neverthrow/.ready && printf verified > ready-order.txt",
  );
});

test("ws contract: ws add names the policy revision and an uncommitted agx.toml", async () => {
  const path = await repo('trunk = "main"\n');
  const selected = await jj(
    ["log", "--no-graph", "-r", "trunk()", "-T", "commit_id"],
    path,
  );
  expect(selected.code, selected.err).toBe(0);
  const revision = selected.out.trim();
  expect(revision).not.toBe("");
  await Bun.write(
    join(path, "agx.toml"),
    'schema = 1\n[ws]\ntrunk = "main"\nready = ["touch working-copy-ready.out"]\n',
  );

  const added = await ws(["add", "uncommitted-policy"], path);
  expect(added.code, added.err).toBe(0);
  expect(added.err).toContain(`ws: policy: agx.toml at ${revision}`);
  expect(added.err).toContain(
    `ws: policy: working-copy agx.toml differs from the policy snapshot at ${revision}; working-copy policy is not used`,
  );
  expect(added.err).toContain(
    `ws: ready: none declared in agx.toml at ${revision}`,
  );
  expect(
    await Bun.file(
      join(wsDir(path, "uncommitted-policy"), "working-copy-ready.out"),
    ).exists(),
  ).toBe(false);
});

test("config contract: printed .ws.toml migration is accepted", async () => {
  const path = await repo('trunk = "main"\nkeep = ["ws_safe"]\n');
  expect((await ws(["add", "safe"], path)).code).toBe(0);
  // Registered, so that doctor reads this repository too.
  await writeL2(path, `migration-${path.split("/").at(-2)}`, "");
  const legacy =
    'ready = ["printf old-ready"]\ntrunk = "main"\nkeep = ["ws_safe"]\nregenerable = ["build/generated"]\n';
  await Bun.write(join(path, ".ws.toml"), legacy);
  const renderedMigration = Bun.TOML.stringify({
    schema: 1,
    ws: Bun.TOML.parse(legacy),
  });
  expect(renderedMigration).toBeDefined();
  if (renderedMigration === undefined) return;
  const migration = renderedMigration.trimEnd();
  expect(migration.startsWith("schema = 1\n")).toBe(true);
  const expected = `ws: ${join(path, ".ws.toml")} is retired. Replace agx.toml with:\n${migration}\nThen delete .ws.toml.\n`;
  const commands = [
    ["add", "blocked"],
    ["refresh", "safe"],
    ["rm", "safe"],
    ["rm", "safe", "--repo", path],
  ];
  for (const args of commands) {
    const result = await ws(args, path);
    expect(result.code, `${args.join(" ")}: ${result.err}`).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toBe(expected);
  }
  const safeGit = join(wsDir(path, "safe"), ".git");
  await Bun.write(safeGit, `gitdir: ${join(path, ".git")}\n`);
  const doctor = await ws(["doctor"], path);
  expect(doctor.code, doctor.err).toBe(2);
  expect(doctor.out).toBe("");
  expect(doctor.err).toBe(expected);
  expect(existsSync(wsDir(path, "safe"))).toBe(true);
  await unlink(safeGit);

  await Bun.write(join(path, "agx.toml"), migration);
  await unlink(join(path, ".ws.toml"));
  const commit = await jj(
    ["commit", "-m", "Commit migrated workspace config"],
    path,
  );
  expect(commit.code, commit.err).toBe(0);
  const bookmark = await jj(["bookmark", "set", "main", "-r", "@-"], path);
  expect(bookmark.code, bookmark.err).toBe(0);
  const migrated = await ws(["rm", "safe", "--repo", path], path);
  // The committed policy is read: its keep list protects the workspace.
  expect(migrated.err).toContain("declared in [ws].keep");
});

test("ws contract: an older jj is refused before any call with the required version", async () => {
  const path = await repo('trunk = "main"\n');
  const fakeBin = join(scratch, "old-jj-bin");
  mkdirSync(fakeBin);
  const trace = join(scratch, "old-jj-calls");
  const realJj = Bun.which("jj");
  expect(realJj).not.toBeNull();
  const fake = join(fakeBin, "jj");
  await Bun.write(
    fake,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(trace)}\nif [ "$1" = "--version" ]; then echo 'jj 0.45.1'; exit 0; fi\nexec ${JSON.stringify(realJj)} "$@"\n`,
  );
  chmodSync(fake, 0o755);
  const directory = join(scratch, "config", "agx", "repos");
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "old-jj.toml");
  await Bun.write(configPath, `schema = 1\nroot = ${JSON.stringify(path)}\n`);
  localPolicyFiles.push(configPath);
  const result = await ws(
    ["rm", "safe"],
    path,
    baseEnv({ PATH: `${fakeBin}:${bin}:${process.env["PATH"]}` }),
  );
  expect(result.code).not.toBe(0);
  expect(result.err).toBe(
    "agx: jj 0.46.0 or newer required; found jj 0.45.1\n",
  );
  expect(result.out).toBe("");
  const calls = await Bun.file(trace).text();
  expect(
    calls
      .trim()
      .split("\n")
      .filter((line) => line === "--version"),
  ).toHaveLength(1);
  expect(calls).not.toMatch(/(?:^|\s)-T(?:\s|$)/u);
});

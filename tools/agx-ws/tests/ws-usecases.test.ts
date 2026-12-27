import { basename } from "node:path";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const WS = join(REPO_ROOT, "tools/agx-ws/src/ws.ts");
type RunResult = { out: string; err: string; code: number };
type Fixture = {
  root: string;
  repo: string;
  workspaceRoot: string;
  remote: string;
  miseState: string;
  records: string;
  env: NodeJS.ProcessEnv;
};

const isolatedEnvironment = (): NodeJS.ProcessEnv => {
  const env = { ...subprocessEnvironment() };
  delete env["AGX_NEXT_STATE_DIR"];
  delete env["AGX_DOCTOR_HOME"];
  delete env["AGX_DOCTOR_WORKSPACE"];
  return env;
};

async function run(
  cmd: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> {
  const child = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { out, err, code };
}

function expectSuccess(result: RunResult, command: string): void {
  expect(result.code, `${command}\n${result.out}\n${result.err}`).toBe(0);
}

async function fixture(config = ""): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "agx-ws-usecase-"));
  const repo = join(root, "project");
  const workspaceRoot = `${repo}.ws`;
  const remote = join(root, "project.git");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const state = join(root, "state");
  const miseState = join(root, "mise-state");
  const graveyard = join(root, "graveyard");
  const records = join(root, "worker-records.json");
  await Promise.all([
    mkdir(bin),
    mkdir(home),
    mkdir(workspaceRoot),
    mkdir(miseState, { recursive: true }),
  ]);
  const env: NodeJS.ProcessEnv = {
    ...isolatedEnvironment(),
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    AGX_STATE_DIR: state,
    AGX_TEST_RECORDS: records,
    MISE_STATE_DIR: miseState,
    MISE_CONFIG_DIR: join(root, "mise-config"),
    MISE_CEILING_PATHS: root,
    MISE_TRUSTED_CONFIG_PATHS: "",
    MISE_PARANOID: "1",
    RIP_GRAVEYARD: graveyard,
    GRAVEYARD: graveyard,
    JJ_USER: "ws-usecase-test",
    JJ_EMAIL: "ws-usecase-test@example.com",
  };
  await Bun.write(join(bin, "agx"), '#!/bin/sh\ncat "$AGX_TEST_RECORDS"\n');
  await Bun.write(join(bin, "stat"), "#!/bin/sh\nprintf 'ext4\\n'\n");
  await Bun.write(join(bin, "mise"), "#!/bin/sh\nexit 0\n");
  await Promise.all(
    ["agx", "stat", "mise"].map(async (name) => chmod(join(bin, name), 0o755)),
  );
  await Bun.write(records, "[]");

  const bare = await run(["git", "init", "--bare", remote], root, env);
  expectSuccess(bare, "git init --bare");
  const initialized = await run(["jj", "git", "init", repo], root, env);
  expectSuccess(initialized, "jj git init");
  const trunkAlias = await run(
    [
      "jj",
      "config",
      "set",
      "--repo",
      'revset-aliases."trunk()"',
      "bookmarks(main)",
    ],
    repo,
    env,
  );
  expectSuccess(trunkAlias, "jj config trunk() alias");
  await Bun.write(join(repo, "tracked.txt"), "trunk content\n");
  await Bun.write(join(repo, ".mise.toml"), "[tools]\n");
  await Bun.write(
    join(repo, "agx.toml"),
    `schema = 1\n[ws]\ntrunk = "main"\n${config}`,
  );
  const committed = await run(["jj", "commit", "-m", "trunk base"], repo, env);
  expectSuccess(committed, "jj commit trunk base");
  const bookmark = await run(
    ["jj", "bookmark", "create", "main", "-r", "@-"],
    repo,
    env,
  );
  expectSuccess(bookmark, "jj bookmark create main");
  const addedRemote = await run(
    ["jj", "git", "remote", "add", "origin", remote],
    repo,
    env,
  );
  expectSuccess(addedRemote, "jj git remote add origin");

  return { root, repo, workspaceRoot, remote, miseState, records, env };
}

async function withFixture(
  action: (created: Fixture) => Promise<void>,
  config = "",
): Promise<void> {
  const created = await fixture(config);
  await using _cleanup = {
    [Symbol.asyncDispose]: async () =>
      rm(created.root, { recursive: true, force: true }),
  };
  await action(created);
}

async function jj(
  f: Fixture,
  args: string[],
  cwd = f.repo,
): Promise<RunResult> {
  return run(["jj", ...args], cwd, f.env);
}

async function addWorkspace(f: Fixture, slug: string): Promise<string> {
  const path = join(f.workspaceRoot, `ws_${slug}`);
  const added = await jj(f, [
    "workspace",
    "add",
    "--name",
    `ws_${slug}`,
    "-r",
    "main",
    path,
  ]);
  expectSuccess(added, `jj workspace add ${slug}`);
  return path;
}

async function commitFile(
  f: Fixture,
  dir: string,
  path: string,
  content: string,
  message: string,
): Promise<void> {
  await Bun.write(join(dir, path), content);
  const committed = await jj(f, ["commit", "-m", message], dir);
  expectSuccess(committed, `jj commit ${message}`);
}

async function pushWorkspaceBookmark(
  f: Fixture,
  dir: string,
  bookmark: string,
): Promise<void> {
  const created = await jj(
    f,
    ["bookmark", "create", bookmark, "-r", "@-"],
    dir,
  );
  expectSuccess(created, `jj bookmark create ${bookmark}`);
  const pushed = await jj(
    f,
    ["git", "push", "--remote", "origin", "--bookmark", bookmark],
    dir,
  );
  expectSuccess(pushed, `jj git push ${bookmark}`);
}

// measured 5807ms on alpha 1.22.5 under host load; the explicit 12000ms cap timed out in the 4b37cfec whole-suite gate, so this uses the file default (setDefaultTimeout 90000)
test("ws usecase: U2 removes a workspace whose non-empty change is reachable from a remote bookmark", async () => {
  await withFixture(async (f) => {
    const collectedPath = await addWorkspace(f, "remote-collected");
    await commitFile(
      f,
      collectedPath,
      "remote-work.txt",
      "published work\n",
      "published work",
    );
    await pushWorkspaceBookmark(f, collectedPath, "published-work");

    const removedPath = await addWorkspace(f, "remote-removed");
    await commitFile(
      f,
      removedPath,
      "remote-rm.txt",
      "published work for rm\n",
      "published rm work",
    );
    await pushWorkspaceBookmark(f, removedPath, "published-rm-work");

    const trunkPath = await addWorkspace(f, "trunk-collected");
    await commitFile(
      f,
      trunkPath,
      "trunk-work.txt",
      "landed work\n",
      "landed work",
    );

    const removed = await run(
      ["bun", WS, "rm", "remote-removed", "--repo", f.repo],
      f.repo,
      f.env,
    );
    expectSuccess(removed, "agx ws rm remote-removed");
    expect(existsSync(removedPath)).toBe(false);

    const advancedTrunk = await jj(
      f,
      ["bookmark", "set", "main", "-r", "@-"],
      trunkPath,
    );
    expectSuccess(advancedTrunk, "jj bookmark set main");

    for (const slug of [basename(collectedPath), basename(trunkPath)]) {
      const gone = await run(
        ["bun", WS, "rm", slug.slice("ws_".length), "--repo", f.repo],
        f.repo,
        f.env,
      );
      expectSuccess(gone, `agx ws rm ${slug}`);
    }
    expect(existsSync(collectedPath)).toBe(false);
    expect(existsSync(trunkPath)).toBe(false);
  });
});

test("ws usecase: U3 keeps and names the ten unpushed changes in a workspace", async () => {
  await withFixture(async (f) => {
    const path = await addWorkspace(f, "unpushed");
    for (let index = 1; index <= 10; index++) {
      const suffix = String(index).padStart(2, "0");
      await commitFile(
        f,
        path,
        `unpublished-${suffix}.txt`,
        `change ${suffix}\n`,
        `unpublished change ${suffix}`,
      );
    }

    const removed = await run(
      ["bun", WS, "rm", "unpushed", "--repo", f.repo],
      f.repo,
      f.env,
    );
    expect(removed.code).toBe(1);
    expect(removed.err).toContain("unlanded changes");
    expect(removed.err).toContain("unpublished change 10");
    for (let index = 1; index <= 10; index++)
      expect(removed.err).toContain(
        `unpublished change ${String(index).padStart(2, "0")}`,
      );
    expect(existsSync(path)).toBe(true);
  });
});

test("ws usecase: U5 rm compares unregistered sibling files to trunk before removal", async () => {
  await withFixture(async (f) => {
    const equal = await addWorkspace(f, "orphan-equal");
    const different = await addWorkspace(f, "orphan-different");
    await commitFile(
      f,
      different,
      "tracked.txt",
      "changed outside trunk\n",
      "orphan tracked difference",
    );
    for (const name of ["ws_orphan-equal", "ws_orphan-different"]) {
      const forgotten = await jj(f, ["workspace", "forget", name]);
      expectSuccess(forgotten, `jj workspace forget ${name}`);
    }

    const listed = await jj(f, ["workspace", "list", "-T", 'name ++ "\\n"']);
    expectSuccess(listed, "jj workspace list");
    expect(listed.out).not.toContain("ws_orphan-equal");
    expect(listed.out).not.toContain("ws_orphan-different");

    const removedEqual = await run(
      ["bun", WS, "rm", "orphan-equal", "--repo", f.repo],
      f.repo,
      f.env,
    );
    expectSuccess(removedEqual, "agx ws rm orphan-equal");
    expect(existsSync(equal)).toBe(false);

    const keptDifferent = await run(
      ["bun", WS, "rm", "orphan-different", "--repo", f.repo],
      f.repo,
      f.env,
    );
    expect(keptDifferent.code).toBe(1);
    expect(keptDifferent.err).toContain("tracked.txt");
    expect(existsSync(different)).toBe(true);
  });
});

test.todo(
  "ws usecase: U9 holds the workspace lock only for forget plus rename to a tombstone — owner agx-ws-rm-tombstone-1026",
  async () => {
    await withFixture(async (f) => {
      const path = await addWorkspace(f, "lock-scope");
      const realJj = Bun.which("jj");
      const realRip = Bun.which("rip");
      expect(realJj).not.toBeNull();
      expect(realRip).not.toBeNull();
      if (realJj === null) return;
      if (realRip === null) return;
      const events = join(f.root, "lock-events.log");
      const lock = join(f.root, "project.ws.lock");
      f.env["WS_LOCK_EVENTS"] = events;
      f.env["WS_LOCK_PATH"] = lock;
      f.env["WS_REAL_JJ"] = realJj;
      f.env["WS_REAL_RIP"] = realRip;
      await Bun.write(
        join(f.root, "bin", "jj"),
        '#!/bin/sh\nif [ -d "$WS_LOCK_PATH" ]; then state=held; else state=free; fi\nprintf "jj\\t%s\\t%s\\n" "$*" "$state" >> "$WS_LOCK_EVENTS"\nexec "$WS_REAL_JJ" "$@"\n',
      );
      await Bun.write(
        join(f.root, "bin", "rip"),
        '#!/bin/sh\nif [ -d "$WS_LOCK_PATH" ]; then state=held; else state=free; fi\nprintf "rip\\t%s\\n" "$state" >> "$WS_LOCK_EVENTS"\nexec "$WS_REAL_RIP" "$@"\n',
      );
      await Promise.all([
        chmod(join(f.root, "bin", "jj"), 0o755),
        chmod(join(f.root, "bin", "rip"), 0o755),
      ]);
      await Bun.write(events, "");

      expectSuccess(
        await run(
          ["bun", WS, "rm", "lock-scope", "--repo", f.repo],
          f.repo,
          f.env,
        ),
        "agx ws rm lock-scope",
      );
      const rows = (await Bun.file(events).text())
        .trim()
        .split("\n")
        .map((line) => line.split("\t"));
      const forget = rows.find(
        (row) =>
          row[0] === "jj" && (row[1]?.includes("workspace forget") ?? false),
      );
      const listing = rows.find(
        (row) =>
          row[0] === "jj" && (row[1]?.includes("workspace list") ?? false),
      );
      const rename = rows.find((row) => row[0] === "rip");
      expect(forget?.[2]).toBe("held");
      expect(listing?.[2]).toBe("free");
      expect(rename?.[1]).toBe("held");
      expect(existsSync(path)).toBe(false);
    });
  },
);

test("ws usecase: U10 removes a workspace's mise trusted-config and tracked-config entries", async () => {
  await withFixture(async (f) => {
    const path = await addWorkspace(f, "mise-cleanup");
    const trusted = join(f.miseState, "trusted-configs");
    const tracked = join(f.miseState, "tracked-configs");
    await Promise.all([
      mkdir(trusted, { recursive: true }),
      mkdir(tracked, { recursive: true }),
    ]);
    await symlink(join(path, ".mise.toml"), join(tracked, "workspace-config"));
    await symlink(path, join(trusted, "workspace-root"));

    const removed = await run(
      ["bun", WS, "rm", "mise-cleanup", "--repo", f.repo],
      f.repo,
      f.env,
    );
    expectSuccess(removed, "agx ws rm mise-cleanup");
    expect(existsSync(path)).toBe(false);
    const [trackedEntries, trustedEntries] = await Promise.all([
      readdir(tracked),
      readdir(trusted),
    ]);
    expect(trackedEntries).toStrictEqual([]);
    expect(trustedEntries).toStrictEqual([]);
  });
});

test.todo(
  "ws usecase: U11 removes a worker store created by agx ws add --worker-store — owner agx-ws-collect-worker-stores-1026",
  async () => {
    await withFixture(async (f) => {
      const added = await run(
        ["bun", WS, "add", "worker-store", "--worker-store", "--repo", f.repo],
        f.repo,
        f.env,
      );
      expectSuccess(added, "agx ws add worker-store --worker-store");
      const path = join(f.workspaceRoot, "ws_worker-store");
      const removed = await run(
        ["bun", WS, "rm", "worker-store", "--repo", f.repo],
        f.repo,
        f.env,
      );
      expectSuccess(removed, "agx ws rm worker-store");
      expect(existsSync(path)).toBe(false);
    });
  },
);

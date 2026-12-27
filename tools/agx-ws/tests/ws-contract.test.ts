import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";
import { parseWorkspaceList, untrackedContent } from "#src/workspace.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
const scratch = mkdtempSync(join(tmpdir(), "agx-ws-contract-"));
const wsCli =
  process.env["WS_TEST_CLI"] ?? join(REPO_ROOT, "tools/agx-ws/src/ws.ts");
const jj = Bun.which("jj") ?? "jj";
let repoCount = 0;

type Fixture = {
  repo: string;
  parent: string;
  workspaces: string[];
  bin: string;
  baseEnv: Record<string, string | undefined>;
};

async function run(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
) {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

async function jjRun(args: string[], cwd: string, env: Fixture["baseEnv"]) {
  const result = await run([jj, ...args], cwd, env);
  expect(result.code, `${args.join(" ")}: ${result.err}`).toBe(0);
  return result;
}

async function fixture(
  workspaceCount: number,
  config = 'trunk = "main"\n',
  initialCommit = true,
): Promise<Fixture> {
  const parent = join(scratch, `repo-${++repoCount}`);
  const repo = join(parent, "project");
  const bin = join(parent, "bin");
  const home = join(parent, "home");
  const state = join(parent, "state");
  const graveyard = join(parent, "graveyard");
  mkdirSync(parent, { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(join(home, ".config", "jj", "repos"), { recursive: true });
  writeFileSync(
    join(home, ".config", "jj", "config.toml"),
    '[revset-aliases]\n"trunk()" = "bookmarks(main)"\n',
  );
  const statShim = join(bin, "stat");
  writeFileSync(statShim, "#!/bin/sh\nprintf 'ext4\\n'\n");
  chmodSync(statShim, 0o755);
  const baseEnv = {
    ...subprocessEnvironment(),
    GC_CALLS_FILE: undefined,
    PATH: `${bin}:${process.env["PATH"]}`,
    HOME: home,
    XDG_STATE_HOME: state,
    AGX_STATE_DIR: join(state, "agx"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    RIP_GRAVEYARD: graveyard,
    GRAVEYARD: graveyard,
    JJ_USER: "ws contract",
    JJ_EMAIL: "ws-contract@example.test",
    AGX_WS_TEST_LOCK_WAIT_MS: "100",
    AGX_WS_TEST_LOCK_POLL_MS: "1",
    AGX_WS_TEST_DRAIN_GRACE_MS: "1",
  };
  const initialized = await run([jj, "git", "init", repo], parent, baseEnv);
  expect(initialized.code, initialized.err).toBe(0);
  writeFileSync(join(repo, "agx.toml"), `schema = 1\n[ws]\n${config}`);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  if (initialCommit) await jjRun(["commit", "-m", "base"], repo, baseEnv);
  await jjRun(
    ["bookmark", "create", "main", "-r", initialCommit ? "@-" : "@"],
    repo,
    baseEnv,
  );
  const workspaces: string[] = [];
  for (let index = 1; index <= workspaceCount; index++) {
    const name = `ws_${index}`;
    const dir = join(dirname(repo), "project.ws", name);
    mkdirSync(join(dirname(repo), "project.ws"), { recursive: true });
    const added = await run(
      [
        jj,
        "workspace",
        "add",
        "--name",
        name,
        "-r",
        "main",
        "--no-colocate",
        dir,
      ],
      repo,
      baseEnv,
    );
    expect(added.code, added.err).toBe(0);
    workspaces.push(dir);
  }
  const agx = join(bin, "agx");
  writeFileSync(agx, "#!/bin/sh\nprintf '%s\\n' '[]'\n");
  chmodSync(agx, 0o755);
  return { repo, parent, workspaces, bin, baseEnv };
}

async function wsCommand(f: Fixture, args: string[]) {
  return run(["bun", wsCli, ...args, "--repo", f.repo], f.repo, f.baseEnv);
}

test("ws usecase: a change landed as a copy is removable by rm", async () => {
  const f = await fixture(1);
  const workspace = f.workspaces[0];
  expect(workspace).toBeDefined();
  if (workspace === undefined) return;

  writeFileSync(join(workspace, "copied.txt"), "copied work\n");
  await jjRun(["commit", "-m", "workspace copy"], workspace, f.baseEnv);
  writeFileSync(join(f.repo, "copied.txt"), "copied work\n");
  await jjRun(["commit", "-m", "same change on trunk"], f.repo, f.baseEnv);
  await jjRun(["bookmark", "set", "main", "-r", "@-"], f.repo, f.baseEnv);

  const result = await wsCommand(f, ["rm", "1"]);
  expect(result.code, `${result.err}\n${result.out}`).toBe(0);
  expect(result.out).toContain("removed");
  expect(existsSync(workspace)).toBe(false);
});

test("ws contract: rm takes a landed copy with ignored node_modules", async () => {
  const f = await fixture(1);
  const workspace = f.workspaces[0];
  expect(workspace).toBeDefined();
  if (workspace === undefined) return;
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
  writeFileSync(join(workspace, "copied.txt"), "copied work\n");
  await jjRun(["commit", "-m", "workspace copy"], workspace, f.baseEnv);
  writeFileSync(join(f.repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(f.repo, "copied.txt"), "copied work\n");
  await jjRun(["commit", "-m", "same change on trunk"], f.repo, f.baseEnv);
  await jjRun(["bookmark", "set", "main", "-r", "@-"], f.repo, f.baseEnv);
  mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });
  writeFileSync(
    join(workspace, "node_modules", "pkg", "index.js"),
    "generated\n",
  );
  const removed = await wsCommand(f, ["rm", "1"]);
  expect(removed.code, removed.err).toBe(0);
  expect(existsSync(workspace)).toBe(false);
});

test("ws contract: untracked inventory ignores ignored and regenerable paths but keeps a real untracked file", async () => {
  const f = await fixture(1, 'trunk = "main"\nregenerable = ["generated/"]\n');
  const workspace = f.workspaces[0];
  expect(workspace).toBeDefined();
  if (workspace === undefined) return;
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
  await jjRun(["commit", "-m", "ignore"], workspace, f.baseEnv);
  await jjRun(["bookmark", "set", "main", "-r", "@-"], workspace, f.baseEnv);
  mkdirSync(join(workspace, "node_modules"));
  mkdirSync(join(workspace, "generated"));
  writeFileSync(join(workspace, "node_modules", "ignored"), "ignored");
  writeFileSync(join(workspace, "generated", "rebuild"), "generated");
  writeFileSync(join(workspace, "real.txt"), "keep");
  const inventory = await untrackedContent(workspace, ["generated/"]);
  expect(inventory.isOk()).toBe(true);
  if (inventory.isErr()) return;
  expect(inventory.value.count).toBe(1);
  expect(inventory.value.paths).toStrictEqual(["real.txt"]);
  const removed = await wsCommand(f, ["rm", "1"]);
  expect(removed.code).not.toBe(0);
  expect(existsSync(join(workspace, "real.txt"))).toBe(true);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("ws doctor inventories returned runs and warns by age", async () => {
  const f = await fixture(1);
  const repos = join(f.baseEnv["XDG_CONFIG_HOME"] ?? "", "agx", "repos");
  mkdirSync(repos, { recursive: true });
  writeFileSync(
    join(repos, "test.toml"),
    `schema = 1\nroot = ${JSON.stringify(f.repo)}\n`,
  );
  const endedAt = Temporal.Now.instant().subtract({ hours: 30 }).toString();
  const record = {
    id: "returned",
    state: "ended",
    returned: false,
    judgment: null,
    ended_at: endedAt,
    workspace: f.workspaces[0],
  };
  writeFileSync(
    join(f.bin, "agx"),
    `#!/bin/sh\nprintf '%s\n' '${JSON.stringify([record])}'\n`,
  );
  const doctor = await run(
    ["bun", wsCli, "doctor", "--quiet"],
    f.repo,
    f.baseEnv,
  );
  expect(doctor.code, doctor.err).toBe(1);
  const schema = z.object({
    type: z.literal("workspace_summary"),
    workspace_count: z.number(),
    unjudged_returned_runs: z.number(),
    oldest_unjudged_age_hours: z.number(),
    unjudged_warn_hours: z.number(),
  });
  const summary = doctor.out
    .split("\n")
    .map((line) => jsonOf(schema).safeParse(line))
    .find((item) => item.success);
  expect(summary?.success).toBe(true);
  expect(summary?.data.workspace_count).toBe(1);
  expect(summary?.data.unjudged_returned_runs).toBe(1);
  expect(summary?.data.oldest_unjudged_age_hours).toBeGreaterThanOrEqual(30);
  expect(summary?.data.unjudged_warn_hours).toBe(24);
  expect(doctor.out).toContain('"finding":"unjudged-age"');
});

test("ws contract: an unparseable workspace list line is reported with its raw text", () => {
  const raw = `not a workspace record ${"x".repeat(320)}`;
  const repo = {
    backing: "/repo",
    name: "repo",
    parent: "/",
    wsRoot: "/repo.ws",
  };
  const row = parseWorkspaceList(repo, raw)[0];
  expect(row?.name).toContain("<invalid-workspace-");
  expect(row?.recordError).toContain(raw.slice(0, 300));
  expect(row?.recordError).not.toContain(raw.slice(0, 301));
});

test("ws contract: a workspace list timestamp error preserves the workspace row", () => {
  const repo = {
    backing: "/repo",
    name: "repo",
    parent: "/",
    wsRoot: "/repo.ws",
  };
  const record = JSON.stringify({
    name: "ws_1",
    root: "/repo.ws/ws_1",
    target: "abc",
    change: "def",
  });
  const rows = parseWorkspaceList(
    repo,
    `${record}\t<Error: Out-of-range date>`,
  );
  expect(
    rows.some((row) => row.dir === "/repo.ws/ws_1" && row.age === "?"),
  ).toBe(true);
  expect(rows.some((row) => row.name.includes("<invalid-workspace-"))).toBe(
    false,
  );
});

test("ws contract: a future workspace commit still produces a valid list row", async () => {
  const f = await fixture(0);
  const future = Temporal.Now.instant().add({ seconds: 60 }).toString();
  const created = await run([jj, "new"], f.repo, {
    ...f.baseEnv,
    JJ_TIMESTAMP: future,
  });
  expect(created.code, created.err).toBe(0);
  const listed = await jjRun(
    [
      "workspace",
      "list",
      "-T",
      'json({"name" => self.name(), "root" => self.root(), "target" => self.target().commit_id(), "change" => self.target().change_id().short(12)}) ++ "\\t" ++ self.target().committer().timestamp().format("%s") ++ "\\n"',
    ],
    f.repo,
    f.baseEnv,
  );
  const repo = {
    backing: f.repo,
    name: "project",
    parent: f.parent,
    wsRoot: join(f.parent, "project.ws"),
  };
  const rows = parseWorkspaceList(repo, listed.out, true);
  expect(rows.some((row) => row.name.includes("<invalid-workspace-"))).toBe(
    false,
  );
  expect(rows.some((row) => row.dir === f.repo)).toBe(true);
});

test.each(["ancestry", "content"])(
  "rm retains %s landed only on local trunk until push",
  async (mode) => {
    const f = await fixture(1);
    const workspace = f.workspaces[0];
    expect(workspace).toBeDefined();
    if (workspace === undefined) return;
    const bare = join(f.parent, "origin.git");
    const init = await run(
      ["git", "init", "--bare", bare],
      f.parent,
      f.baseEnv,
    );
    expect(init.code, init.err).toBe(0);
    await jjRun(["git", "remote", "add", "origin", bare], f.repo, f.baseEnv);
    await jjRun(
      ["git", "push", "--remote", "origin", "--bookmark", "main"],
      f.repo,
      f.baseEnv,
    );
    writeFileSync(join(workspace, "payload.txt"), "payload\n");
    await jjRun(["commit", "-m", "payload"], workspace, f.baseEnv);
    if (mode === "ancestry") {
      await jjRun(
        ["bookmark", "set", "main", "-r", "@-", "--allow-backwards"],
        workspace,
        f.baseEnv,
      );
    } else {
      writeFileSync(join(f.repo, "payload.txt"), "payload\n");
      await jjRun(["commit", "-m", "same content"], f.repo, f.baseEnv);
      await jjRun(
        ["bookmark", "set", "main", "-r", "@-", "--allow-backwards"],
        f.repo,
        f.baseEnv,
      );
    }
    const before = await wsCommand(f, ["rm", "1"]);
    expect(before.code, before.out + before.err).not.toBe(0);
    await jjRun(
      ["git", "push", "--remote", "origin", "--bookmark", "main"],
      f.repo,
      f.baseEnv,
    );
    const after = await wsCommand(f, ["rm", "1"]);
    expect(after.code, after.out + after.err).toBe(0);
    expect(existsSync(workspace)).toBe(false);
  },
);

test("rm uses the local trunk when no remote-tracking trunk exists", async () => {
  const f = await fixture(1);
  const workspace = f.workspaces[0];
  expect(workspace).toBeDefined();
  if (workspace === undefined) return;
  writeFileSync(join(workspace, "local.txt"), "local\n");
  await jjRun(["commit", "-m", "local payload"], workspace, f.baseEnv);
  await jjRun(
    ["bookmark", "set", "main", "-r", "@-", "--allow-backwards"],
    workspace,
    f.baseEnv,
  );
  const removed = await wsCommand(f, ["rm", "1"]);
  expect(removed.code, removed.out + removed.err).toBe(0);
  expect(existsSync(workspace)).toBe(false);
});

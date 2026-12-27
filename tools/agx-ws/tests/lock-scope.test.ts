import { afterAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "@agx/shared/test-wait.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { putFakeRip } from "#tests/fake-rip.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const scratch = await mkdtemp(join(tmpdir(), "ws-lock-scope-"));
const ws = join(REPO_ROOT, "tools/agx-ws/src/ws.ts");
const realJj = Bun.which("jj");
afterAll(async () => rm(scratch, { recursive: true, force: true }));
let count = 0;

async function fixture(slugs: string[]) {
  const root = join(scratch, String(++count));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const lock = `${repo}.ws.lock`;
  await mkdir(bin, { recursive: true });
  const env = {
    ...subprocessEnvironment(),
    JJ_CONFIG: "",
    PATH: `${bin}:${process.env["PATH"]}`,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    AGX_STATE_DIR: join(root, "state/agx"),
    RIP_GRAVEYARD: join(root, "graveyard"),
    GRAVEYARD: join(root, "graveyard"),
    JJ_USER: "test",
    JJ_EMAIL: "test@example.com",
  };
  const run = async (cmd: string[], cwd = repo) => {
    const child = Bun.spawn(cmd, {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(45_000),
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, err, code };
  };
  const jj = async (args: string[], cwd = repo) =>
    run([realJj ?? "jj", ...args], cwd);
  const command = async (args: string[]) =>
    run([process.execPath, ws, ...args]);
  const commandWithEnv = async (args: string[]) => {
    const commandEnv = { ...env, PATH: `${bin}:${process.env["PATH"]}` };
    const child = Bun.spawn([process.execPath, ws, ...args], {
      cwd: repo,
      env: commandEnv,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(45_000),
    });
    return Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).then(([out, err, code]) => ({ out, err, code }));
  };
  const shim = async (name: string, body: string) => {
    const file = join(bin, name);
    await Bun.write(file, `#!/usr/bin/env bun\n${body}\n`);
    await chmod(file, 0o755);
  };
  await mkdir(env.HOME);
  await mkdir(join(root, "config", "jj", "repos"), { recursive: true });
  expect((await jj(["git", "init", repo], root)).code).toBe(0);
  expect(
    (
      await jj(
        [
          "config",
          "set",
          "--repo",
          'revset-aliases."trunk()"',
          "bookmarks(main)",
        ],
        repo,
      )
    ).code,
  ).toBe(0);
  await Bun.write(join(repo, "a.txt"), "base\n");
  await Bun.write(join(repo, "agx.toml"), 'schema = 1\n[ws]\ntrunk = "main"\n');
  expect((await jj(["commit", "-m", "base"])).code).toBe(0);
  expect((await jj(["bookmark", "create", "main", "-r", "@-"])).code).toBe(0);
  const dir = (slug: string) => join(`${repo}.ws`, `ws_${slug}`);
  await mkdir(`${repo}.ws`);
  for (const slug of slugs)
    expect(
      (
        await jj([
          "workspace",
          "add",
          "--name",
          `ws_${slug}`,
          "-r",
          "main",
          dir(slug),
        ])
      ).code,
    ).toBe(0);
  putFakeRip(bin);
  await shim("stat", 'process.stdout.write("ext4\\n");');
  await shim("agx", 'process.stdout.write("[]");');
  return { root, repo, lock, env, run, jj, command, commandWithEnv, shim, dir };
}

async function waitFor(file: string) {
  await waitUntil(`gate ${file}`, async () => Bun.file(file).exists());
}

async function waitForWaiter(dir: string, pid: number): Promise<string[]> {
  let entries: string[] = [];
  await waitUntil(`process ${pid} waits for the lock`, async () => {
    entries = await readdir(dir).catch(() => []);
    return entries.some((entry) => entry.startsWith(`${pid}-`));
  });
  return entries;
}

test("ws contract: a lock waiter killed by SIGTERM or SIGINT leaves no waiter record", async () => {
  for (const [signal, exitCode] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    const f = await fixture(["waiting"]);
    await Bun.write(
      join(f.lock, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        what: "fixture holder",
        since: Temporal.Now.instant().toString(),
      }),
    );
    const child = Bun.spawn([process.execPath, ws, "rm", "waiting"], {
      cwd: f.repo,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(45_000),
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    await (async () => {
      const dir = `${f.lock}.waiters`;
      const entries = await waitForWaiter(dir, child.pid);
      expect(entries.some((entry) => entry.startsWith(`${child.pid}-`))).toBe(
        true,
      );
      child.kill(signal);
      const [, err, code] = await output;
      expect(code, err).toBe(exitCode);
      expect(
        (await readdir(dir).catch(() => [])).some((entry) =>
          entry.startsWith(`${child.pid}-`),
        ),
      ).toBe(false);
    })().finally(() => {
      child.kill();
    });
  }
});

test.each([
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const)(
  "ws contract: %s right after the waiter record is written leaves none either",
  async (signal, exitCode) => {
    const f = await fixture([]);
    const script = join(f.root, "wait.ts");
    // It signals itself as soon as the record is there, before the next statement: a signal from outside seldom meets that moment.
    await Bun.write(
      script,
      `import { mock } from "bun:test";
import * as fs from "node:fs";
const write = fs.writeFileSync;
mock.module("node:fs", () => ({ ...fs, writeFileSync: (path, ...rest) => {
  write(path, ...rest);
  if (String(path).includes(".waiters")) process.kill(process.pid, process.argv[3]);
} }));
const { withWorkspaceLock } = await import(${JSON.stringify(join(REPO_ROOT, "tools/agx-ws/src/lock.ts"))});
await withWorkspaceLock(process.argv[2], "fixture", async () => { throw new Error("the lock was free"); });
`,
    );
    await Bun.write(
      join(f.lock, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        what: "fixture holder",
        since: Temporal.Now.instant().toString(),
      }),
    );
    const child = Bun.spawn([process.execPath, script, f.lock, signal], {
      env: f.env,
      stdout: "ignore",
      stderr: "pipe",
      timeout: 60_000,
    });
    const err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(exitCode);
    expect(await readdir(`${f.lock}.waiters`).catch(() => [])).toStrictEqual(
      [],
    );
  },
);

const delegateJj = `const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], {stdout:"inherit",stderr:"inherit"}); process.exitCode = await child.exited;`;

// Include contents and metadata, so even a rewritten identical cache is a mutation.

test("WS-LOCK-SCOPE: waiting add gets the next turn after one removal; wait names holder and time", async () => {
  const f = await fixture(["a"]);
  const gate = join(f.root, "removing");
  const events = join(f.root, "events.jsonl");
  await Bun.write(events, "");
  await f.shim(
    "jj",
    `
const args = process.argv.slice(2);
if (args.includes("add")) {
  const file = Bun.file(${JSON.stringify(events)});
  await Bun.write(file, await file.text() + JSON.stringify("add acquired") + "\\n");
}
if (args.includes("forget") && args.includes("ws_a")) {
  const file = Bun.file(${JSON.stringify(events)});
  await Bun.write(file, await file.text() + JSON.stringify("removal") + "\\n");
  await Bun.write(${JSON.stringify(gate)}, "started");
  const {readdir} = await import("node:fs/promises");
  const {join} = await import("node:path");
  const waiterDir = ${JSON.stringify(`${f.lock}.waiters`)};
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const entries = await readdir(waiterDir).catch(() => []);
    const queued = await Promise.all(entries.map(entry => Bun.file(join(waiterDir, entry)).text().catch(() => "")));
    if (queued.some(owner => owner.includes('"what":"agx ws add admitted"'))) break;
    await Bun.sleep(20);
  }
  await Bun.sleep(6_200);
}
${delegateJj}`,
  );
  const removing = f.command(["rm", "a"]);
  await waitFor(gate);
  const added = await f.command(["add", "admitted"]);
  expect(added.code, added.err).toBe(0);
  expect(added.err).toMatch(
    /waiting [5-9]\d*s for agx ws rm a \(pid \d+, host .+, since .+\) on /u,
  );
  const removed = await removing;
  expect(removed.code, removed.err).toBe(0);
  const order = (await Bun.file(events).text()).trim().split("\n");
  expect(order.indexOf(JSON.stringify("add acquired"))).toBe(1);
  expect(
    await stat(`${f.lock}.waiters`).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
});

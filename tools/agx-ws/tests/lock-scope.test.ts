import { afterAll, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  stat,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "@agx/shared/test-wait.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const scratch = await mkdtemp(join(tmpdir(), "ws-gc-lock-scope-"));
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
  // These lock-scope fixtures exercise collection races, not the default grace policy.
  const command = async (args: string[]) =>
    run([
      process.execPath,
      ws,
      ...args,
      ...(args[0] === "gc" && !args.includes("--grace-minutes")
        ? ["--grace-minutes", "0"]
        : []),
    ]);
  const commandWithEnv = async (args: string[]) => {
    const commandEnv = { ...env, PATH: `${bin}:${process.env["PATH"]}` };
    const child = Bun.spawn(
      [
        process.execPath,
        ws,
        ...args,
        ...(args[0] === "gc" && !args.includes("--grace-minutes")
          ? ["--grace-minutes", "0"]
          : []),
      ],
      {
        cwd: repo,
        env: commandEnv,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(45_000),
      },
    );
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
async function snapshot(root: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (const name of (await readdir(root)).toSorted()) {
    const path = join(root, name);
    const info = await lstat(path);
    let content: unknown;
    if (info.isDirectory()) content = await snapshot(path);
    else if (info.isSymbolicLink()) content = await readlink(path);
    else content = Bun.hash(await Bun.file(path).arrayBuffer()).toString();
    rows.push([
      name,
      info.mode,
      info.size,
      info.mtimeMs,
      info.ctimeMs,
      content,
    ]);
  }
  return rows;
}

function withoutAge(output: string) {
  const parsed = jsonOf(
    z.looseObject({ rows: z.array(z.array(z.string())) }),
  ).safeParse(output);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return null;
  return {
    ...parsed.data,
    rows: parsed.data.rows.map((row) =>
      row.map((value, i) => (i === 4 ? "<age>" : value)),
    ),
  };
}

for (const existingState of [false, true])
  // measured 5277ms on the census of alpha under host load
  test(`AGX-GC-DRYRUN-READONLY-PARENT-1025: single and all with ${existingState ? "existing" : "missing"} state`, async () => {
    const f = await fixture(["readonly"]);
    const state = join(f.root, "state/agx");
    if (existingState) {
      await Bun.write(
        join(state, "workspace-index.jsonl"),
        JSON.stringify({ root: f.repo, workspace: f.dir("readonly") }) + "\n",
      );
      await Bun.write(
        join(state, "workspace-verdicts.json"),
        '{"sentinel":"unchanged"}\n',
      );
    }
    await Bun.write(
      join(f.root, "config/agx/repos/fixture.toml"),
      `schema = 1\nroot = ${JSON.stringify(f.repo)}\n`,
    );
    const args = ["gc", "--dry-run", "--include-unrecorded", "--json"];
    const before = await snapshot(f.root);
    const writable = [];
    for (const scope of [["--repo", f.repo], ["--all"]]) {
      const result = await f.command([...args, ...scope]);
      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain("removable");
      writable.push(result);
      expect(await snapshot(f.root)).toStrictEqual(before);
    }
    const protectedDirs = [f.root, `${f.repo}.ws`, join(f.root, "config")];
    if (existingState) protectedDirs.push(state);
    for (const dir of protectedDirs) await chmod(dir, 0o555);
    await (async () => {
      const readonlyBefore = await snapshot(f.root);
      for (const [index, scope] of [["--repo", f.repo], ["--all"]].entries()) {
        const result = await f.command([...args, ...scope]);
        expect(result.code, result.err).toBe(0);
        const expected = writable[index];
        expect(expected).toBeDefined();
        if (expected === undefined) return;
        // Commit age advances between invocations; compare all other JSON fields.
        expect(withoutAge(result.out)).toStrictEqual(withoutAge(expected.out));
        // 1.22.38 emits synchronous progress with measured elapsed time.
        expect(
          result.err.replaceAll(/elapsed=\d+\.\d+s/gu, "elapsed=<time>"),
        ).toBe(
          expected.err.replaceAll(/elapsed=\d+\.\d+s/gu, "elapsed=<time>"),
        );
        expect(await snapshot(f.root)).toStrictEqual(readonlyBefore);
      }
    })().finally(() => {
      for (const dir of protectedDirs) chmodSync(dir, 0o755);
    });
  });

test("WS-GC-LOCK-SCOPE: dry runs neither acquire a held lock nor snapshot dirty files", async () => {
  const f = await fixture(["dirty"]);
  await Bun.write(join(f.dir("dirty"), "pending.txt"), "unsnapshotted\n");
  const op = [
    "--ignore-working-copy",
    "op",
    "log",
    "--no-graph",
    "-n",
    "1",
    "-T",
    "id",
  ];
  const before = await f.jj(op);
  const owner = JSON.stringify({
    pid: process.pid,
    host: hostname(),
    what: "agx ws add fixture-holder",
    since: Temporal.Now.instant().toString(),
  });
  await Bun.write(join(f.lock, "owner.json"), owner);
  await f.shim(
    "jj",
    `
const args = process.argv.slice(2);
if (!args.includes("--ignore-working-copy") && !args.includes("--version")) { process.stderr.write("unexpected write"); process.exit(9); }
${delegateJj}`,
  );
  const dry = await f.command(["gc", "--dry-run", "--include-unrecorded"]);
  expect(dry.code, dry.err).toBe(0);
  expect(await Bun.file(join(f.lock, "owner.json")).text()).toBe(owner);
  expect(
    await stat(`${f.lock}.waiters`).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
  expect((await f.jj(op)).out).toBe(before.out);
  expect(await Bun.file(join(f.dir("dirty"), "pending.txt")).text()).toBe(
    "unsnapshotted\n",
  );
});

// measured 31580ms on the census of alpha under host load
test("WS-GC-LOCK-SCOPE: add acquires while the aggregate read-only classification is delayed", async () => {
  const f = await fixture(["a", "b", "c", "d", "e", "f"]);
  for (const slug of ["a", "b", "c", "d", "e", "f"]) {
    await Bun.write(join(f.dir(slug), "a.txt"), `${slug} has pending work\n`);
    expect((await f.jj(["status"], f.dir(slug))).code).toBe(0);
  }
  const gate = join(f.root, "classifying");
  const admitted = join(f.root, "admitted");
  const gaveUp = join(f.root, "gave-up");
  await f.shim(
    "jj",
    `
const args = process.argv.slice(2);
if (args.includes("log") && args.some(arg => arg.includes("::working_copies()"))) {
  const holder = Bun.file(${JSON.stringify(join(f.lock, "owner.json"))});
  if (await holder.exists() && (await holder.text()).includes('"what":"agx ws gc')) { process.stderr.write("classification holds store lock"); process.exit(9); }
  await Bun.write(${JSON.stringify(gate)}, "started");
  // The classification goes on only after the add is done; an add that waited for it would never be.
  const until = performance.now() + 120_000;
  while (!(await Bun.file(${JSON.stringify(admitted)}).exists())) {
    if (performance.now() > until) { await Bun.write(${JSON.stringify(gaveUp)}, "the add waited"); break; }
    await Bun.sleep(20);
  }
}
${delegateJj}`,
  );
  const gc = f.commandWithEnv(["gc", "--apply", "--include-unrecorded"]);
  await waitFor(gate);
  const added = await f.commandWithEnv(["add", "admitted"]);
  await Bun.write(admitted, "yes");
  expect(added.code, added.err).toBe(0);
  expect(await Bun.file(gaveUp).exists()).toBe(false);
  expect(await Bun.file(join(f.dir("admitted"), "a.txt")).exists()).toBe(true);
  const collected = await gc;
  expect(collected.code, collected.err).toBe(0);
  expect(collected.out).not.toContain("classification holds store lock");
});

test("WS-GC-LOCK-SCOPE: waiting add gets the next turn after one removal; wait names holder and time", async () => {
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
  const gc = f.command(["gc", "--apply", "--include-unrecorded"]);
  await waitFor(gate);
  const added = await f.command(["add", "admitted"]);
  expect(added.code, added.err).toBe(0);
  expect(added.err).toMatch(
    /waiting [5-9]\d*s for agx ws gc ws_a \(pid \d+, host .+, since .+\) on /u,
  );
  const collected = await gc;
  expect(collected.code, collected.err).toBe(0);
  const order = (await Bun.file(events).text()).trim().split("\n");
  expect(order.indexOf(JSON.stringify("add acquired"))).toBe(1);
  expect(
    await stat(`${f.lock}.waiters`).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
});

test("WS-GC-LOCK-SCOPE: changed working copy and run verdicts are re-checked while locked", async () => {
  for (const change of ["file", "untracked", "run"] as const) {
    const f = await fixture(["changed"]);
    const gate = join(f.root, "rechecked");
    const initial = join(f.root, "initial-classification");
    const row = [
      {
        id: "new-run",
        state: "running",
        workspace: f.dir("changed"),
        cwd: f.dir("changed"),
        continues: null,
      },
    ];
    if (change === "run") {
      await f.shim(
        "agx",
        `
const locked = await Bun.file(${JSON.stringify(join(f.lock, "owner.json"))}).exists();
const previous = Bun.file(${JSON.stringify(initial)});
const recheck = await previous.exists() && locked;
await Bun.write(previous, "first inventory seen");
if (recheck) await Bun.write(${JSON.stringify(gate)}, "under lock");
process.stdout.write(JSON.stringify(recheck ? ${JSON.stringify(row)} : []));`,
      );
    } else {
      await f.shim(
        "jj",
        `
const args = process.argv.slice(2);
if (args.includes("log") && args.some(arg => arg.includes("::working_copies()"))) {
  const previouslyClassified = await Bun.file(${JSON.stringify(initial)}).exists();
  const locked = await Bun.file(${JSON.stringify(join(f.lock, "owner.json"))}).exists();
  if (!previouslyClassified) await Bun.write(${JSON.stringify(initial)}, "first classification seen");
  else if (locked) {
  await Bun.write(${JSON.stringify(join(f.dir("changed"), change === "file" ? "a.txt" : "pending.txt"))}, "keep this work\\n");
  await Bun.write(${JSON.stringify(gate)}, "under lock");
  }
}
${delegateJj}`,
      );
    }
    const collected = await f.commandWithEnv([
      "gc",
      "--apply",
      "--include-unrecorded",
    ]);
    expect(collected.code, collected.err).toBe(0);
    expect(await Bun.file(gate).text()).toBe("under lock");
    const reason = {
      file: "unsnapshotted working-copy changes: yes: bytes differ at a.txt",
      untracked: "untracked content: 1 files (pending.txt)",
      run: "live or continuing run new-run",
    };
    expect(collected.out).toContain(reason[change]);
    expect(collected.out).not.toContain("\tcollected\t");
    expect(await Bun.file(join(f.dir("changed"), "a.txt")).exists()).toBe(true);
    expect(
      (await f.jj(["--ignore-working-copy", "workspace", "list"])).out,
    ).toContain("ws_changed");
  }
});

test("WS-GC-LOCK-SCOPE: gc skips a repository locked by add", async () => {
  const f = await fixture(["kept"]);
  await Bun.write(
    join(f.lock, "owner.json"),
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      what: "agx ws add owner",
      since: Temporal.Now.instant().toString(),
    }),
  );
  const collected = await f.commandWithEnv([
    "gc",
    "--apply",
    "--include-unrecorded",
  ]);
  expect(collected.code, collected.err).toBe(0);
  expect(collected.out).toContain("agx ws add owner");
  expect(collected.out).toContain("collection skipped");
  expect(await Bun.file(join(f.dir("kept"), "a.txt")).exists()).toBe(true);
  const owner = jsonOf(z.object({ what: z.string() })).safeParse(
    await Bun.file(join(f.lock, "owner.json")).text(),
  );
  expect(owner.success && owner.data.what).toBe("agx ws add owner");
});

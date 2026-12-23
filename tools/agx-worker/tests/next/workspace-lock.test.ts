import { Result } from "better-result";
import { sendSignal } from "@agx/shared/system.ts";
import { prepareTicketRepo } from "#tests/ticket-repo.ts";
import {
  afterAll,
  afterEach,
  expect,
  test,
  setDefaultTimeout,
  spyOn,
} from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { createTempTracker } from "#tests/temp.ts";
import {
  acquireWorkspaceLock,
  publishCurrentRuns,
  WorkspaceLockUnusable,
} from "#src/next/store.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";

setDefaultTimeout(60_000);
const temps = createTempTracker();
afterAll(temps.assertRemoved);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test("store contract: run publication waits for a held lock like judge and names the holder", async () => {
  const root = temps.register(mkdtempSync(join(tmpdir(), "agx-publish-lock-")));
  const script = join(root, "publication-holder.ts");
  const store = new URL("../../src/next/store.ts", import.meta.url).pathname;
  writeFileSync(
    script,
    `import { join } from "node:path";
import { acquireWorkspaceLock } from ${JSON.stringify(store)};
const root = process.argv[2];
if (root === undefined) throw new Error("missing root");
const lock = await acquireWorkspaceLock(join(root, "current-runs.json"), root);
if (lock.isErr()) throw lock.error;
const released = new Promise<void>((resolve) => {
  process.stdin.once("data", () => resolve());
  process.stdin.once("end", () => resolve());
});
process.stdout.write(String(process.pid) + "\\n");
await released;
await lock.value.release();
`,
  );
  const holder = Bun.spawn([process.execPath, script, root], {
    env: subprocessEnvironment(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      await holder.stdin.end();
      await holder.exited;
      rmSync(root, { recursive: true, force: true });
    },
  };
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(first.value).trim()).toBe(String(holder.pid));
  let elapsed = 0;
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  using _restore = {
    [Symbol.dispose]: () => {
      stderr.mockRestore();
    },
  };
  await publishCurrentRuns(root, undefined, {
    now: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
      await Promise.resolve();
    },
    pollIntervalMs: 5000,
  });
  expect(elapsed).toBe(30_000);
  const output = stderr.mock.calls.map(([value]) => String(value)).join("");
  expect(output).toContain("stayed busy past 30000ms");
  expect(output).toContain(`holder pid=${holder.pid}`);
  expect(output).toContain("publication-holder.ts");
});

test("store contract: a non-contention flock error reports its errno", async () => {
  const root = temps.register(mkdtempSync(join(tmpdir(), "agx-flock-error-")));
  using _cleanup = {
    [Symbol.dispose]: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
  const lock = await acquireWorkspaceLock(root, root, () => -1);
  expect(lock).toStrictEqual(
    Result.err(new WorkspaceLockUnusable({ message: "flock failed: errno 9" })),
  );
});

async function until(predicate: () => boolean, awaited = "the test predicate") {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  expect.unreachable(`timed out after 20000ms waiting for: ${awaited}`);
}

const Row = z.looseObject({
  id: z.string(),
  kind: z.string(),
  pid: z.number().optional(),
});

async function fixture(delayRoute = false) {
  const root = temps.register(
    mkdtempSync(join(tmpdir(), `agx-test-${process.pid}-workspace-lock-`)),
  );
  await prepareTicketRepo(root);
  const state = join(root, "state");
  mkdirSync(state);
  const log = join(state, "records.jsonl");
  const gate = join(root, "release");
  const routeGate = join(root, "release-route");
  let routing = false;
  const marker = join(root, "workers.jsonl");
  const worker = join(root, "worker.ts");
  const ticket = join(root, "ticket.md");
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const workerPids: number[] = [];
  writeFileSync(
    ticket,
    `+++\nschema = 2\nname = "workspace-lock"\nwrites = []\noutcome = "one writer"\nverify = ["true"]\n[proposition]\nid = "ONE"\nclaim = "one worker per workspace"\nrefuted_by = "two workers"\n+++\nFixture.\n`,
  );
  writeFileSync(
    worker,
    `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, JSON.stringify({pid: process.pid}) + "\\n");
while (!existsSync(${JSON.stringify(gate)})) await Bun.sleep(10);
console.log(JSON.stringify({ report: { summary: "done", changes: [], checks: [], for_coordinator: [], open: [] }, vendor_session: "fixture-session" }));
`,
  );
  const jev = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => {
      // Only the first request waits: the run that continues "prior" may route too, and it must
      // get through while the first dispatch is still held in routing.
      const held = delayRoute && !routing;
      routing = true;
      if (held) while (!existsSync(routeGate)) await Bun.sleep(10);
      return Response.json({
        answers: { worker: { choice: "mechanical", confidence: 0.9 } },
      });
    },
  });
  const seed = (id: string, pid: number, ended = false, workspace = root) => {
    appendFileSync(
      log,
      `${JSON.stringify({ kind: "started", id, at: "2026-10-16T01:00:00Z", ticket: "prior", writes: [], cwd: workspace, workspace, row: "terra-high", dispatcher_session: null, vendor_session: "fixture-session", pid })}\n`,
    );
    if (ended)
      appendFileSync(
        log,
        `${JSON.stringify({ kind: "ended", id, at: "2026-10-16T01:10:00Z", exit: 0, report_path: null, vendor_session: "fixture-session", verify: [] })}\n`,
      );
  };
  seed("prior", process.pid, true);
  const env = {
    ...subprocessEnvironment(),
    AGX_STATE_DIR: state,
    XDG_STATE_HOME: join(root, "tmp"),
    JEV_URL: `http://127.0.0.1:${jev.port}/choice`,
    AGX_WORKER_BIN: worker,
    TYPESAFE_API_KEY: "test-key",
    AGX_CONFIG: new URL("../../src/roster/policy.example.toml", import.meta.url)
      .pathname,
    AGX_DISPATCHER_SESSION: undefined,
    CLAUDE_CODE_SESSION_ID: undefined,
    CODEX_SESSION_ID: undefined,
  };
  const launch = (resume = true, workspace = root) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "tools/agx-worker/src/next/cli.ts",
        "run",
        ticket,
        "--cd",
        workspace,
        ...(resume ? ["--continue", "prior"] : []),
      ],
      {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    children.push(child);
    const result = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([exit, stdout, stderr]) => ({ exit, stdout, stderr }));
    return { child, result };
  };
  const records = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .flatMap((line) => {
        const row = jsonOf(Row).safeParse(line);
        return row.success ? [row.data] : [];
      });
  const workers = () => {
    if (!existsSync(marker)) return [];
    return readFileSync(marker, "utf8")
      .trim()
      .split("\n")
      .flatMap((line) => {
        const row = jsonOf(z.object({ pid: z.number() })).safeParse(line);
        return row.success ? [row.data.pid] : [];
      });
  };
  const listed = async () => {
    const child = Bun.spawn(
      [process.execPath, "tools/agx-worker/src/next/cli.ts", "ls", "--json"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
    );
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const parsed = jsonOf(
      z.array(
        z.looseObject({
          id: z.string(),
          state: z.string(),
          outcome: z.string().nullable(),
          signal: z.string().optional(),
        }),
      ),
    ).safeParse(text);
    expect(parsed.success).toBe(true);
    return parsed.success ? parsed.data : [];
  };
  cleanups.push(async () => {
    writeFileSync(gate, "release");
    writeFileSync(routeGate, "release");
    for (const child of children) child.kill();
    await Promise.all(children.map(async (child) => child.exited));
    for (const pid of workerPids) {
      const killed = sendSignal(pid, "SIGKILL");
      if (killed.isErr())
        expect(
          z.object({ code: z.literal("ESRCH") }).safeParse(killed.error)
            .success,
        ).toBe(true);
    }
    await jev.stop(true);
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    gate,
    routeGate,
    ticket,
    routing: () => routing,
    seed,
    launch,
    records,
    workers,
    listed,
    workerPids,
    env,
    log,
  };
}

test("a recorded live workspace refuses fresh and continued runs before worker spawn", async () => {
  const f = await fixture();
  f.seed("live-holder", process.pid);
  const before = f.records();
  for (const resume of [false, true]) {
    const result = await f.launch(resume, `${f.root}/unused/..`).result;
    expect(result.exit).toBe(2);
    expect(result.stderr).toContain("live-holder");
    expect(result.stderr).toContain(f.root);
  }
  expect(f.records().filter((row) => row.kind !== "refusal")).toStrictEqual(
    before,
  );
  expect(f.records().filter((row) => row.kind === "refusal")).toHaveLength(2);
  expect(f.workers()).toStrictEqual([]);
});

test("a live worker blocks both modes; another workspace and a run after completion start", async () => {
  const f = await fixture();
  const first = f.launch(false);
  await until(() => f.workers().length === 1);
  const holder = f
    .records()
    .find((row) => row.kind === "started" && row.id !== "prior");
  expect(holder).toBeDefined();
  for (const resume of [false, true]) {
    const refused = await f.launch(resume).result;
    expect(refused.exit).toBe(2);
    expect(refused.stderr).toContain(holder?.id ?? "missing-holder");
  }
  const other = join(f.root, "other");
  mkdirSync(other);
  await prepareTicketRepo(other);
  const independent = f.launch(false, other);
  await until(() => f.workers().length === 2);
  writeFileSync(f.gate, "release");
  expect((await first.result).exit).toBe(0);
  expect((await independent.result).exit).toBe(0);
  expect((await f.launch().result).exit).toBe(0);
  expect(f.workers()).toHaveLength(3);
}, 60_000);

test("simultaneous continuations admit exactly one worker and one started record", async () => {
  const f = await fixture();
  const runs = Array.from({ length: 4 }, () => f.launch());
  await until(() => f.workers().length === 1);
  await until(
    () => runs.filter((run) => run.child.exitCode !== null).length === 3,
  );
  const started = f
    .records()
    .filter((row) => row.kind === "started" && row.id !== "prior");
  expect(started).toHaveLength(1);
  const refused = await Promise.all(
    runs
      .filter((run) => run.child.exitCode !== null)
      .map(async (run) => run.result),
  );
  expect(refused).toHaveLength(3);
  for (const result of refused) {
    expect(result.exit).toBe(2);
    expect(result.stderr).toContain(started[0]?.id ?? "missing-holder");
  }
  writeFileSync(f.gate, "release");
  const results = await Promise.all(runs.map(async (run) => run.result));
  expect(results.filter((result) => result.exit === 0)).toHaveLength(1);
  expect(f.workers()).toHaveLength(1);
});

test("a dispatch delayed in routing refuses the run that acquired its workspace meanwhile", async () => {
  const f = await fixture(true);
  const delayed = f.launch(false);
  await until(f.routing);
  const winner = f.launch();
  await until(() => f.workers().length === 1);
  const holder = f
    .records()
    .find((row) => row.kind === "started" && row.id !== "prior");
  writeFileSync(f.routeGate, "release");
  const refused = await delayed.result;
  expect(refused.exit).toBe(2);
  expect(refused.stderr).toContain(holder?.id ?? "missing-holder");
  expect(f.workers()).toHaveLength(1);
  writeFileSync(f.gate, "release");
  expect((await winner.result).exit).toBe(0);
});

test("workspace ownership lasts through verification after the worker exits", async () => {
  const f = await fixture();
  const verifying = join(f.root, "verifying");
  const verifyGate = join(f.root, "release-verify");
  const verifier = join(f.root, "verify.ts");
  writeFileSync(
    verifier,
    `import { existsSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(verifying)}, "ready");\nwhile (!existsSync(${JSON.stringify(verifyGate)})) await Bun.sleep(10);\n`,
  );
  const command = `bun ${verifier}`;
  const fixtureVerify = 'verify = ["true"]';
  const ticketText = readFileSync(f.ticket, "utf8");
  expect(ticketText).toContain(fixtureVerify);
  writeFileSync(
    f.ticket,
    ticketText.replace(fixtureVerify, `verify = [${JSON.stringify(command)}]`),
  );
  // Register first so a failed assertion cannot strand the verifier during cleanup.
  cleanups.unshift(async () => {
    await Bun.write(verifyGate, "release");
  });
  writeFileSync(f.gate, "release");
  const first = f.launch();
  await until(() => existsSync(verifying), "the verify command to start");
  const holder = f
    .records()
    .find((row) => row.kind === "started" && row.id !== "prior");
  const refused = await f.launch().result;
  expect(refused.exit).toBe(2);
  expect(refused.stderr).toContain(holder?.id ?? "missing-holder");
  expect(f.workers()).toHaveLength(1);
  expect((await f.listed()).find((row) => row.id === holder?.id)).toMatchObject(
    {
      state: "running",
      outcome: null,
    },
  );
  // The vendor has exited: verify is gated, but the agx lease must remain live.
  expect(() => process.kill(f.workers()[0] ?? 0, 0)).toThrow("ESRCH");
  expect(process.kill(first.child.pid, 0)).toBe(true);
  const wait = Bun.spawn(
    [
      process.execPath,
      "tools/agx-worker/src/next/cli.ts",
      "ls",
      "--wait",
      holder?.id ?? "missing-holder",
      "--json",
    ],
    {
      env: { ...f.env, AGX_WAIT_POLL_MS: "10" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  cleanups.unshift(async () => {
    wait.kill();
    await wait.exited;
  });
  const waited = new Response(wait.stdout).text();
  await Bun.sleep(200);
  expect(wait.exitCode).toBeNull();
  expect(
    f.records().some((row) => row.id === holder?.id && row.kind === "ended"),
  ).toBe(false);
  writeFileSync(verifyGate, "release");
  expect((await first.result).exit).toBe(0);
  expect(await wait.exited).toBe(0);
  expect(
    f.records().some((row) => row.id === holder?.id && row.kind === "ended"),
  ).toBe(true);
  // The worker changed nothing promised (writes = []); the verify marker and gate files it and this
  // test leave in the workspace are outside writes, so the ended run is no-change, not ok.
  expect(await waited).toContain('"outcome":"no-change"');
});

test("SIGKILL releases ownership despite a surviving worker and folds the old run as ended lost", async () => {
  const f = await fixture();
  const first = f.launch();
  await until(() => f.workers().length === 1);
  const old = f
    .records()
    .find((row) => row.kind === "started" && row.id !== "prior");
  const pid = f.workers()[0];
  expect(pid).toBeDefined();
  if (pid === undefined) return;
  // This child outlives its dispatcher; keep it alive until the new dispatch acquires flock.
  f.workerPids.push(pid);
  first.child.kill("SIGKILL");
  await first.child.exited;
  const before = await Bun.file(f.log).text();
  expect((await f.listed()).find((row) => row.id === old?.id)).toMatchObject({
    state: "ended",
    outcome: "lost",
  });
  expect(await Bun.file(f.log).text()).toBe(before);
  expect(
    f.records().some((row) => row.id === old?.id && row.kind === "ended"),
  ).toBe(false);
  const next = f.launch();
  await until(() => f.workers().length === 2);
  expect(process.kill(pid, 0)).toBe(true);
  writeFileSync(f.gate, "release");
  expect((await next.result).exit).toBe(0);
  // Release also lets the orphaned fixture exit; reap through its inherited stdout pipe.
  await first.result;
  f.workerPids.splice(0);
});

for (const [signal, exit] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const) {
  test(`${signal} records ended stopped and continuation without a session explains fresh start`, async () => {
    const f = await fixture();
    const first = f.launch(false);
    await until(() => f.workers().length === 1);
    first.child.kill(signal);
    expect((await first.result).exit).toBe(exit);
    // The process has exited, so its ended record is already durable. current-runs.json is not
    // rewritten on stop (contract: listing does not repair publications), so assert the log and ls.
    const ended = f
      .records()
      .find((entry) => entry.id !== "prior" && entry.kind === "ended");
    expect(ended).toMatchObject({
      kind: "ended",
      outcome: "stopped",
      exit,
      signal,
    });
    const row = (await f.listed()).find((entry) => entry.id !== "prior");
    expect(row).toMatchObject({ state: "ended", outcome: "stopped", signal });
    const before = f.records();
    const child = Bun.spawn(
      [
        process.execPath,
        "tools/agx-worker/src/next/cli.ts",
        "run",
        f.ticket,
        "--cd",
        f.root,
        "--continue",
        row?.id ?? "missing",
      ],
      {
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const [code, , stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain("no vendor session");
    expect(stderr).toContain("ended stopped");
    expect(stderr).toContain(`agx worker run ${f.ticket}`);
    expect(
      f.records().filter((entry) => entry.kind !== "refusal"),
    ).toStrictEqual(before);
    expect(
      f.records().filter((entry) => entry.kind === "refusal"),
    ).toHaveLength(1);
  });
}

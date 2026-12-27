import { prepareTicketRepo } from "#tests/ticket-repo.ts";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import {
  changedFiles,
  changedPaths,
  deriveOutcome,
  promisedPaths,
  workspaceSnapshot,
} from "#src/next/outcome.ts";
import { parseReport, WorkerReport } from "#src/report.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const roots: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "agx-derived-outcomes-"));
  roots.push(root);
  return root;
};

test("outcome contract: a complete return whose check result is not a string is not malformed", () => {
  const base = { summary: "done", changes: [], for_coordinator: [], open: [] };
  for (const result of [42, false, { passed: 3 }, null, [1, true], "ok"]) {
    const report = parseReport(
      undefined,
      JSON.stringify({
        ...base,
        checks: [{ cmd: "check", exit: 0, result }],
      }),
    );
    expect(report.isOk()).toBe(true);
    if (report.isErr()) continue;
    expect(report.value.report.checks[0]?.result).toBe(
      typeof result === "string" ? result : JSON.stringify(result),
    );
    expect(
      deriveOutcome({
        timedOut: false,
        refused: false,
        verify: [],
        reportValid: report.isOk(),
        changed: 1,
      }),
    ).toBe("ok");
  }
  const missing = parseReport(
    undefined,
    JSON.stringify({
      ...base,
      checks: [{ cmd: "check", exit: 0 }],
    }),
  );
  expect(missing.isOk()).toBe(false);
  expect(
    deriveOutcome({
      timedOut: false,
      refused: false,
      verify: [],
      reportValid: missing.isOk(),
      changed: 1,
    }),
  ).toBe("malformed");
});

/** The warning each fixture mode writes to stderr; a mode without one has no entry. */
const warningOf: Partial<Record<string, string>> = {
  "trailing-text": "WARN trailing text after report JSON: extra text",
};

test("ended fixtures retain measured outcomes while routing omits ungraded raw history", async () => {
  const root = scratch();
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  await prepareTicketRepo(workspace);
  const state = join(root, "state");
  const Request = z.looseObject({
    state: z.looseObject({}),
    questions: z.object({
      worker: z.looseObject({ criteria: z.record(z.string(), z.string()) }),
    }),
  });
  let captured: z.output<typeof Request> | undefined;
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const parsed = jsonOf(Request).safeParse(await request.text());
      if (parsed.success) captured = parsed.data;
      return Response.json({ answers: { worker: { choice: "mechanical" } } });
    },
  });
  servers.push(server);
  // string-wrapped: a claude receipt carries the worker's final message in `result`
  // (src/report.ts receiptReportInput: "the claude receipt carries the worker's final
  // message in result"), and tests/claude-report-parse.test.ts "a valid report in result
  // is the report". A valid report JSON there is therefore a returned report, not malformed.
  const cases: [string, string][] = [
    ["no-change", "no-change"],
    ["verify-failed", "verify-failed"],
    ["timeout", "timeout"],
    ["killed-bound", "timeout"],
    ["string-wrapped", "ok"],
    ["ok", "ok"],
    ["malformed", "malformed"],
    ["refused", "refused"],
    ["structured", "ok"],
    ["last-message", "ok"],
    ["string-report", "malformed"],
    ["trailing-text", "ok"],
    ["capacity", "capacity"],
  ];
  const expected: string[] = [];
  const env = {
    ...subprocessEnvironment(),
    AGX_STATE_DIR: state,
    XDG_STATE_HOME: join(root, "xdg-state"),
    AGX_CODEX_HOST_FILE: join(root, "absent-host.toml"),
    JEV_URL: `http://127.0.0.1:${server.port}/choice`,
    AGX_WORKER_BIN: join(import.meta.dir, "fixtures/outcome-worker.ts"),
    TYPESAFE_API_KEY: "test-key",
    AGX_CONFIG: join(
      REPO_ROOT,
      "tools/agx-worker/src/roster/policy.example.toml",
    ),
  };
  for (const [mode, outcome] of cases) {
    const ticket = join(workspace, `${mode}.md`);
    writeFileSync(
      ticket,
      `+++\nschema = 2\ntimeout_s = 60\nname = "${mode}"\nwrites = ["work.txt"]\noutcome = "fixture"\nverify = ["${mode === "verify-failed" ? "false" : "true"}"]\n[proposition]\nid = "OUTCOME"\nclaim = "derived outcomes"\nrefuted_by = "incorrect classification"\n+++\nFixture.\n`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
        "run",
        ticket,
        "--cd",
        workspace,
      ],
      {
        env: { ...env, AGX_OUTCOME_FIXTURE: mode },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 240_000,
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    // contract.md: vendor capacity ends the run with exit 75; killed runs exit 143.
    let expectedExit = 0;
    if (mode === "killed-bound") expectedExit = 143;
    else if (mode === "capacity") expectedExit = 75;
    expect(exit, `${mode}: ${stderr}\n${stdout}`).toBe(expectedExit);
    const receipt = jsonOf(z.looseObject({ outcome: z.string() })).safeParse(
      stdout,
    );
    expect(receipt.success).toBe(true);
    expect(receipt.data?.outcome).toBe(outcome);
    // A mode without a warning expects the empty string, which every text contains.
    expect(stderr).toContain(warningOf[mode] ?? "");
    expect(captured?.state["history"]).toBeUndefined();
    // Local grades are audit data; only the roster's published evidence enters routing.
    expect(captured?.questions.worker.criteria["mechanical"]).toContain(
      "Classify only the ticket",
    );
    expect(captured?.questions.worker.criteria["split"]).toContain(
      "independent outcomes",
    );
    expected.push(outcome);
  }
  const listed = Bun.spawnSync(
    [
      process.execPath,
      join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
      "ls",
      "--json",
    ],
    { env, timeout: 240_000 },
  );
  expect(listed.exitCode).toBe(0);
  const rows = jsonOf(
    z.array(
      z.looseObject({
        outcome: z.string(),
        changed_files: z.number().optional(),
      }),
    ),
  ).safeParse(listed.stdout.toString());
  expect(rows.success).toBe(true);
  expect(rows.data?.map((row) => row.outcome)).toStrictEqual(expected);
  expect(rows.data?.map((row) => row.changed_files)).toStrictEqual([
    0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  ]);
  const events = readFileSync(join(state, "records.jsonl"), "utf8")
    .trim()
    .split("\n");
  const ended = events.flatMap((line) => {
    const parsed = jsonOf(
      z.looseObject({ kind: z.literal("ended"), outcome: z.string() }),
    ).safeParse(line);
    return parsed.success ? [parsed.data.outcome] : [];
  });
  expect(ended).toStrictEqual(expected);
  const stats = Bun.spawnSync(
    [
      process.execPath,
      join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
      "stats",
    ],
    { env, timeout: 240_000 },
  );
  expect(stats.exitCode).toBe(0);
  const counts = jsonOf(
    z.looseObject({ by_outcome: z.record(z.string(), z.number()) }),
  ).safeParse(stats.stdout.toString());
  expect(counts.success).toBe(true);
  if (!counts.success) return;
  expect(counts.data.by_outcome).toMatchObject({
    timeout: 2,
    capacity: 1,
    refused: 1,
  });
});

test("workspace evidence detects added, deleted and edited files without counting preexisting dirt", () => {
  const root = scratch();
  writeFileSync(join(root, "dirty.txt"), "preexisting dirt");
  writeFileSync(join(root, "delete.txt"), "remove me");
  const before = workspaceSnapshot(root);
  writeFileSync(join(root, "dirty.txt"), "edited dirt");
  writeFileSync(join(root, "added.txt"), "new");
  rmSync(join(root, "delete.txt"));
  const after = workspaceSnapshot(root);
  expect(before.isOk() && after.isOk()).toBe(true);
  // The snapshots are compared only after the check above, which fails when either one is an error.
  const beforeFiles = before.unwrapOr(new Map<string, string>());
  const afterFiles = after.unwrapOr(new Map<string, string>());
  expect(changedFiles(beforeFiles, beforeFiles)).toBe(0);
  expect(changedFiles(beforeFiles, afterFiles)).toBe(3);
  expect(changedPaths(beforeFiles, afterFiles)).toStrictEqual([
    "added.txt",
    "delete.txt",
    "dirty.txt",
  ]);
});

test("outcome contract: a continuation that edits outside writes is not no-change", () => {
  const root = scratch();
  mkdirSync(join(root, "packages", "heritage"), { recursive: true });
  const before = workspaceSnapshot(root);
  writeFileSync(join(root, "packages", "heritage", "source.ts"), "export {}\n");
  const after = workspaceSnapshot(root);
  expect(before.isOk() && after.isOk()).toBe(true);
  if (!before.isOk() || !after.isOk()) return;
  const paths = changedPaths(before.value, after.value);
  expect(paths).toStrictEqual(["packages/heritage/source.ts"]);
  expect(
    deriveOutcome({
      timedOut: false,
      refused: false,
      verify: [],
      reportValid: true,
      changed: paths.length,
    }),
  ).toBe("ok");
});

test("outcome contract: a run whose tree is unchanged is no-change", () => {
  const root = scratch();
  writeFileSync(join(root, "existing.txt"), "stable\n");
  const before = workspaceSnapshot(root);
  const after = workspaceSnapshot(root);
  expect(before.isOk() && after.isOk()).toBe(true);
  if (!before.isOk() || !after.isOk()) return;
  const paths = changedPaths(before.value, after.value);
  expect(paths).toStrictEqual([]);
  expect(
    deriveOutcome({
      timedOut: false,
      refused: false,
      verify: [],
      reportValid: true,
      changed: paths.length,
    }),
  ).toBe("no-change");
});

/** The report a complete return leaves: twelve checks, the last one unknown, and the summary the worker wrote. */
function expectReturnedReport(reportText: string) {
  const report = jsonOf(WorkerReport).safeParse(reportText);
  expect(report.success).toBe(true);
  expect(report.data?.checks.length).toBe(12);
  expect(report.data?.checks[11]?.exit).toBe("unknown");
  expect(report.data?.checks[11]?.exit_text).toBe("不明");
  expect(report.data?.summary).toContain("パッケージを2611へコピー");
}

/** The report of an unreadable final message: an error that says it is not JSON. */
function expectUnreadableReport(reportText: string) {
  const report = jsonOf(z.looseObject({ error: z.string() })).safeParse(
    reportText,
  );
  expect(report.success).toBe(true);
  expect(report.data?.error).toContain("the final message is not JSON");
}

test("outcome contract: malformed only when the returned report is unreadable", async () => {
  const root = scratch();
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  await prepareTicketRepo(workspace);
  const state = join(root, "state");
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({ answers: { worker: { choice: "mechanical" } } }),
  });
  servers.push(server);
  const env = {
    ...subprocessEnvironment(),
    AGX_STATE_DIR: state,
    XDG_STATE_HOME: join(root, "xdg-state"),
    AGX_CODEX_HOST_FILE: join(root, "absent-host.toml"),
    // This harness supplies a complete PATH and tests report outcomes, not mise trust.
    AGX_WORKER_PATH_SOURCE: "dispatcher",
    JEV_URL: `http://127.0.0.1:${server.port}/choice`,
    AGX_WORKER_BIN: join(import.meta.dir, "fixtures/outcome-worker.ts"),
    TYPESAFE_API_KEY: "test-key",
    AGX_CONFIG: join(
      REPO_ROOT,
      "tools/agx-worker/src/roster/policy.example.toml",
    ),
  };

  const cases: [string, string, (reportText: string) => void][] = [
    ["real-returned", "ok", expectReturnedReport],
    ["unreadable-report", "malformed", expectUnreadableReport],
  ];
  for (const [mode, outcome, assertReport] of cases) {
    const ticket = join(workspace, `${mode}.md`);
    writeFileSync(
      ticket,
      `+++\nschema = 2\ntimeout_s = 60\nname = "${mode}"\nwrites = ["work.txt"]\noutcome = "fixture"\nverify = ["true"]\n[proposition]\nid = "OUTCOME"\nclaim = "readable returned reports"\nrefuted_by = "incorrect classification"\n+++\nFixture.\n`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
        "run",
        ticket,
        "--cd",
        workspace,
      ],
      {
        env: { ...env, AGX_OUTCOME_FIXTURE: mode },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 240_000,
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, stderr).toBe(0);
    const receipt = jsonOf(
      z.looseObject({
        id: z.string(),
        outcome: z.string(),
        report_path: z.string(),
      }),
    ).safeParse(stdout);
    expect(receipt.success).toBe(true);
    if (!receipt.success) continue;
    expect(receipt.data.outcome).toBe(outcome);

    const runDir = dirname(receipt.data.report_path);
    expect(existsSync(join(runDir, "fixture.result.md"))).toBe(true);
    const events = readFileSync(join(state, "records.jsonl"), "utf8")
      .trim()
      .split("\n");
    const ended = events
      .flatMap((line) => {
        const parsed = jsonOf(
          z.looseObject({
            kind: z.string(),
            id: z.string(),
            outcome: z.string().optional(),
            returned: z.boolean().optional(),
            changed_files: z.number().optional(),
          }),
        ).safeParse(line);
        return parsed.success &&
          parsed.data.kind === "ended" &&
          parsed.data.id === receipt.data.id
          ? [parsed.data]
          : [];
      })
      .at(-1);
    expect(ended).toMatchObject({
      kind: "ended",
      outcome,
      returned: true,
      changed_files: 1,
    });

    const reportText = readFileSync(receipt.data.report_path, "utf8");
    const workspaceChanges = jsonOf(
      z.looseObject({
        workspace_changes: z.object({
          changed_files: z.number(),
          changed_paths: z.array(z.string()),
        }),
      }),
    ).safeParse(reportText);
    expect(workspaceChanges.success).toBe(true);
    expect(workspaceChanges.data?.workspace_changes).toStrictEqual({
      changed_files: 1,
      changed_paths: ["work.txt"],
    });
    assertReport(reportText);
  }
});

test("outcome contract: a capacity reroute that finds a row continues on that row", async () => {
  const root = scratch();
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  await prepareTicketRepo(workspace);
  const state = join(root, "state");
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({ answers: { worker: { choice: "mechanical" } } }),
  });
  servers.push(server);
  const ticket = join(workspace, "capacity-once.md");
  writeFileSync(
    ticket,
    // A 600 s box leaves rows whose published duration fits the reroute's 60% limit; a 60 s box refuses every row.
    `+++\nschema = 2\ntimeout_s = 600\nname = "capacity-once"\nwrites = ["work.txt"]\noutcome = "fixture"\nverify = ["true"]\n[proposition]\nid = "OUTCOME"\nclaim = "capacity reroute finds a row"\nrefuted_by = "incorrect classification"\n+++\nFixture.\n`,
  );
  const child = Bun.spawn(
    [
      process.execPath,
      join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
      "run",
      ticket,
      "--cd",
      workspace,
    ],
    {
      env: {
        ...subprocessEnvironment(),
        AGX_STATE_DIR: state,
        XDG_STATE_HOME: join(root, "xdg-state"),
        AGX_CODEX_HOST_FILE: join(root, "absent-host.toml"),
        JEV_URL: `http://127.0.0.1:${server.port}/choice`,
        AGX_WORKER_BIN: join(import.meta.dir, "fixtures/outcome-worker.ts"),
        TYPESAFE_API_KEY: "test-key",
        AGX_CONFIG: join(
          REPO_ROOT,
          "tools/agx-worker/src/roster/policy.example.toml",
        ),
        AGX_OUTCOME_FIXTURE: "capacity-once",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, `${stderr}\n${stdout}`).toBe(0);
  const receipt = jsonOf(
    z.looseObject({
      outcome: z.string(),
      rows: z.array(z.string()).optional(),
    }),
  ).safeParse(stdout);
  expect(receipt.success).toBe(true);
  if (!receipt.success) return;
  expect(receipt.data.rows).toHaveLength(2);
  expect(receipt.data.outcome).toBe("ok");
});

test("outcome contract: only changes within writes count, so verification caches cannot make a run ok", () => {
  const cwd = scratch();
  const changed = [
    ".rumdl_cache/0.2.78/a.json",
    "scripts/a.ts",
    "scripts/deep/b.ts",
    "tools/other.ts",
    "wsl/drive-mount.ts",
  ];
  const writes = ["scripts/**", "wsl/drive-mount.ts", "$AGX_RUN_DIR/**"];
  expect(promisedPaths(changed, writes, cwd)).toStrictEqual([
    "scripts/a.ts",
    "scripts/deep/b.ts",
    "wsl/drive-mount.ts",
  ]);
  // An absolute glob inside the workspace counts; one outside it matches nothing there.
  expect(
    promisedPaths(changed, [join(cwd, "tools/*.ts"), "/elsewhere/**"], cwd),
  ).toStrictEqual(["tools/other.ts"]);
  // The reported failure: verification wrote only a lint cache, so the run changed nothing promised.
  const promised = promisedPaths([".rumdl_cache/0.2.78/a.json"], writes, cwd);
  expect(
    deriveOutcome({
      timedOut: false,
      refused: false,
      verify: [],
      reportValid: true,
      changed: promised.length,
    }),
  ).toBe("no-change");
});

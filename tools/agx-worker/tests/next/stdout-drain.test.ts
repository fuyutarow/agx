import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@agx/shared/zod.ts";
import { decodedJson } from "#tests/decode.ts";
import { createTempTracker } from "#tests/temp.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const tempDirs = createTempTracker();
const registerTempDir = tempDirs.register;

const CLI = join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts");
const scratch = registerTempDir(
  mkdtempSync(join(tmpdir(), `agx-test-${process.pid}-stdout-drain-`)),
);
const state = join(scratch, "state");
const expectedRuns = 3_000;
mkdirSync(state);
const records = Array.from({ length: expectedRuns }, (_, index) =>
  JSON.stringify({
    kind: "started",
    id: `run-${index}`,
    at: "2026-10-14T00:00:00Z",
    ticket: `ticket-${index}`,
    writes: [],
    cwd: "/agx-drain/cwd",
    workspace: "/agx-drain/cwd",
    row: "codex",
    dispatcher_session: null,
    vendor_session: null,
    pid: 2_147_483_647,
  }),
).join("\n");
writeFileSync(join(state, "records.jsonl"), `${records}\n`);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  tempDirs.assertRemoved();
});

test("ls JSON drains completely when the pipe reader starts slowly", async () => {
  const child = Bun.spawn([process.execPath, CLI, "ls", "--json"], {
    env: { ...subprocessEnvironment(), AGX_STATE_DIR: state },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  await Bun.sleep(200);
  const output = await new Response(child.stdout).text();
  const code = await child.exited;

  expect(code).toBe(0);
  const decoded = decodedJson(z.array(z.looseObject({})), output);
  expect(decoded).toHaveLength(expectedRuns);
});

test("unknown command still exits non-zero", () => {
  const child = Bun.spawnSync([process.execPath, CLI, "unknown-command"], {
    env: { ...subprocessEnvironment(), AGX_STATE_DIR: state },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });

  expect(child.exitCode).not.toBe(0);
});

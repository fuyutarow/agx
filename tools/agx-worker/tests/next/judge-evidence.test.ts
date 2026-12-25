import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";

import { z } from "@agx/shared/zod.ts";
import { decodedJson } from "#tests/decode.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";
const Receipt = z.object({
  id: z.string(),
  verdict: z.string(),
  note: z.string().optional(),
  at: z.string(),
});
const Judgment = z.object({
  decision: z.string(),
  note: z.string(),
  evidence: z
    .array(
      z.object({ path: z.string(), sha256: z.string(), content: z.string() }),
    )
    .optional(),
});
const root = await mkdtemp(join(tmpdir(), "judge-evidence-"));
const records = join(root, "records.jsonl");
const cli = join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts");
const id = "evidence-fixture";
const base = `${JSON.stringify({ kind: "started", id, at: "2026-10-17T00:00:00Z", ticket: "fixture", writes: [], cwd: root, workspace: root, row: "fixture", dispatcher_session: null, vendor_session: null, pid: 0 })}\n${JSON.stringify({ kind: "ended", id, at: "2026-10-17T00:01:00Z", exit: 1, report_path: null, vendor_session: null, verify: [] })}\n`;
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function judge(args: string[], runId = id) {
  const child = Bun.spawn([process.execPath, cli, "judge", runId, ...args], {
    env: { ...subprocessEnvironment(), AGX_STATE_DIR: root },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, exit };
}
test("repeatable evidence appends exactly one opaque judgment with byte digests and contents", async () => {
  await writeFile(records, base);
  const first = {
    path: join(root, "evidence-0.txt"),
    content: '{"bits":[{"id":"a","p":0.1,"reason":"no"}]}\n',
  };
  const second = {
    path: join(root, "evidence-1.txt"),
    content: "\uFEFFopaque evidence 世界\r\n",
  };
  await writeFile(first.path, first.content);
  await writeFile(second.path, second.content);
  const result = await judge([
    "accept",
    "--override",
    "exercise evidence recording on an incomplete fixture",
    "--evidence",
    first.path,
    "--evidence",
    second.path,
  ]);
  expect(result.exit).toBe(0);
  const lines = (await readFile(records, "utf8")).trimEnd().split("\n");
  expect(lines).toHaveLength(3);
  const event = decodedJson(Judgment, lines[2] ?? "");
  expect(event.decision).toBe("accept");
  const evidence = [first, second].map(({ path, content }) => ({
    path,
    sha256: createHash("sha256").update(content).digest("hex"),
    content,
  }));
  expect(event.evidence).toStrictEqual(evidence);
});
test("missing evidence appends no partial judgment", async () => {
  await writeFile(records, base);
  const result = await judge([
    "reject",
    "--evidence",
    join(root, "evidence-0.txt"),
    "--evidence",
    join(root, "missing"),
  ]);
  expect(result.exit).toBe(2);
  expect(await readFile(records, "utf8")).toBe(base);
});
test("judge success prints the recorded receipt", async () => {
  await writeFile(records, base);
  const result = await judge(["reject", "--note", "manual"]);
  expect(result.exit).toBe(0);
  expect(result.stderr).toBe("");
  const receipt = decodedJson(Receipt, result.stdout);
  expect(receipt).toStrictEqual({
    id,
    verdict: "reject",
    note: "manual",
    at: receipt.at,
  });
  expect(receipt.at.length).toBeGreaterThan(0);
  const judgmentLine = (await readFile(records, "utf8"))
    .trimEnd()
    .split("\n")[2];
  const event = decodedJson(Judgment, judgmentLine ?? "");
  expect(event.note).toBe("manual");
  expect(event.evidence).toBeUndefined();
});

test("judge failure reports an unknown run and prints no receipt", async () => {
  await writeFile(records, base);
  const result = await judge(["accept"], "missing");
  expect(result.exit).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("unknown run id 'missing'");
  expect(await readFile(records, "utf8")).toBe(base);
});

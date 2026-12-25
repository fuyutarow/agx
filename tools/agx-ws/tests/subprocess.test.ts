import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StepFailed } from "#src/errors.ts";
import { runStep } from "#src/subprocess.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

test("WS-ADD-HANG: finished child returns its status while a descendant retains both pipes", async () => {
  const result = await runStep(
    ["sh", "-c", "sleep 30 & echo $!; echo diagnostic >&2; exit 7"],
    tmpdir(),
    { timeoutMs: 2_000 },
  );
  expect(result.isOk()).toBe(true);
  if (result.isErr()) return;
  // The step returned without waiting for the descendant: the 30-second sleeper is still
  // alive, since signalling a process that has exited throws.
  process.kill(Number(result.value.out.toString().trim()), "SIGKILL");
  expect(result.value.code).toBe(7);
  expect(result.value.err).toContain("diagnostic");
});

test("WS-ADD-HANG: a live child deadline names the step and unresolved await", async () => {
  const result = await runStep(["sh", "-c", "exec sleep 30"], tmpdir(), {
    timeoutMs: 50,
  });
  expect(result.isOk()).toBe(false);
  if (result.isOk()) return;
  expect(result.error).toBeInstanceOf(StepFailed);
  expect(result.error.message).toContain("sh -c exec sleep 30");
  expect(result.error.message).toContain("waiting for child.exited");
});

test.each(["capture", "inherit", "json"])(
  "WS-ADD-HANG: the calling process exits with retained pipes (%s)",
  async (output) => {
    const root = await mkdtemp(join(tmpdir(), "ws-add-handle-"));
    const driver = join(root, "driver.ts");
    await Bun.write(
      driver,
      `import {runStep} from ${JSON.stringify(join(REPO_ROOT, "tools/agx-ws/src/subprocess.ts"))};
const result = await runStep(["sh", "-c", "sleep 30 & echo $!; exit 9"], ${JSON.stringify(root)}, {timeoutMs: 15000, output: ${JSON.stringify(output)}});
if (result.isErr()) throw result.error;
process.stdout.write(result.value.out);
process.exitCode = result.value.code;
`,
    );
    const child = Bun.spawn([process.execPath, driver], {
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(25_000),
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    process.kill(Number((out + err).trim()), "SIGKILL");
    expect(code, err).toBe(9);
    await rm(root, { recursive: true, force: true });
  },
);

test("WS-ADD-HANG: concurrently drains complete output larger than pipe capacity", async () => {
  const result = await runStep(
    [
      process.execPath,
      "-e",
      `process.stdout.write("a".repeat(262144)); process.stderr.write("b".repeat(262144));`,
    ],
    tmpdir(),
    { timeoutMs: 5000 },
  );
  expect(result.isOk()).toBe(true);
  if (result.isErr()) return;
  expect(result.value.code).toBe(0);
  expect(result.value.out.length).toBe(262144);
  expect(result.value.err.length).toBe(262144);
});

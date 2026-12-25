import { expect, test } from "bun:test";
import { join } from "node:path";
import { subprocessEnvironment } from "#src/subprocess-env.ts";
import { REPO_ROOT } from "#src/repo-root.ts";

// A pipe takes 64 KB at once. The rest leaves only while the writer lives.
const BYTES = 1_000_000;

test("a process that leaves has written all of its output", async () => {
  const leave = join(REPO_ROOT, "tools/shared/src/leave.ts");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { leave } from ${JSON.stringify(leave)};
process.stdout.write("x".repeat(${BYTES}));
process.stderr.write("y".repeat(${BYTES}));
await leave(3);`,
    ],
    {
      env: subprocessEnvironment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect([out.length, err.length, exit]).toStrictEqual([BYTES, BYTES, 3]);
});

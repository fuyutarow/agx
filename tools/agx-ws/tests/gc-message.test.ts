import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

test.each([[[]], [["--apply", "--all"]], [["--legacy"]], [["--help"]]])(
  "agx ws gc %j exits 2 and names agx ws store",
  async (options) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tools/agx-ws/src/ws.ts"),
        "gc",
        ...options,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, err).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("`agx ws store` stores finished workspaces");
  },
);

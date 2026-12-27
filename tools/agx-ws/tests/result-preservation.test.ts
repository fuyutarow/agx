// Which files `rm` may take because a run directory holds them.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { unlink, symlink, truncate } from "node:fs/promises";
import { rootFileFileset, untrackedContent } from "#src/workspace.ts";
import { WS, scratch, run, jj, shim, repo } from "#tests/workspace-fixture.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

describe("result preservation", () => {
  test("removed harvest command is unknown", async () => {
    shim("agx-ws", `exec bun "${WS}" "$@"`);
    const result = await run(
      ["bun", join(REPO_ROOT, "tools/agx/src/agx.ts"), "ws", "harvest"],
      scratch,
    );
    expect(result.code).not.toBe(0);
    expect(result.err.toLowerCase()).toContain("unknown command");
  });

  test("result preservation requires every file, equal bytes and no symlink escape", async () => {
    const path = await repo('trunk = "main"\n');
    const runDir = join(scratch, "preservation-run");
    // 1.22.32 excludes ignored files; use real untracked results here.
    for (let i = 0; i < 7; i++) {
      await Bun.write(join(path, `${i}.result.md`), `result-${i}`);
      await Bun.write(join(runDir, "results", `${i}.result.md`), `result-${i}`);
    }
    const inventory = async () => untrackedContent(path, [], 10_000, [runDir]);
    const complete = await inventory();
    expect(complete.isOk() && complete.value.count).toBe(0);
    await Bun.write(join(runDir, "results", "6.result.md"), "different bytes");
    const changed = await inventory();
    expect(changed.isOk() && changed.value.count).toBe(1);
    await unlink(join(runDir, "results", "6.result.md"));
    await symlink(
      join(path, "6.result.md"),
      join(runDir, "results", "6.result.md"),
    );
    const escaped = await inventory();
    expect(escaped.isOk() && escaped.value.count).toBe(1);

    const oversizedSource = join(path, "large.result.bin");
    const oversizedCopy = join(runDir, "results", "large.result.bin");
    await Bun.write(oversizedSource, "");
    await Bun.write(oversizedCopy, "");
    await truncate(oversizedSource, 16 * 1024 * 1024 + 1);
    await truncate(oversizedCopy, 16 * 1024 * 1024 + 1);
    const oversized = await inventory();
    expect(oversized.isOk() && oversized.value.count).toBe(2);
  });

  test("filesets select literal paths without selecting neighboring files", async () => {
    const path = await repo();
    const names = [
      ".dx/verdicts/20261019_x%2Emd.jsonl",
      'space and "quote".txt',
      "operators (a|b)&~glob:*.txt",
      "back\\slash.txt",
      "日本語.txt",
      "tab\tline\n.txt",
    ];
    for (const name of names) {
      await Bun.write(join(path, name), `literal ${name}`);
      await Bun.write(join(path, `${name}.neighbor`), "wrong file");
    }
    expect((await jj(["status"], path)).code).toBe(0);
    for (const name of names) {
      const shown = await jj(["file", "show", rootFileFileset(name)], path);
      expect(shown.code, shown.err).toBe(0);
      expect(shown.out).toBe(`literal ${name}`);
    }
  });
});

// These cases reproduce the incident with an empty saved diff and exercise real CLI effects.

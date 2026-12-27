// forgetting unjudged workspaces and discovering repositories. Split from workspace.test.ts so that the gate runs the parts side by side.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  records,
  ws,
  jj,
  setRecords,
  repo,
  wsDir,
  stateTestEnv,
} from "#tests/workspace-fixture.ts";

describe("SEP-WS-FORGET-UNJUDGED-1023", () => {
  test("failed readiness retains a workspace if readiness published an unjudged run", async () => {
    const command = `printf '%s' '[{"id":"during-ready","state":"ended","workspace":"PLACEHOLDER","judgment":null}]' > ${JSON.stringify(records)}; exit 9`;
    const path = await repo('trunk = "main"\n');
    const dir = wsDir(path, "rollback");
    await Bun.write(
      join(path, "agx.toml"),
      `schema = 1\n[ws]\ntrunk = "main"\nready = [${JSON.stringify(command.replace("PLACEHOLDER", dir))}]\n`,
    );
    expect(
      (await jj(["commit", "-m", "rollback readiness policy"], path)).code,
    ).toBe(0);
    expect((await jj(["bookmark", "set", "main", "-r", "@-"], path)).code).toBe(
      0,
    );
    setRecords([]);
    const result = await ws(["add", "rollback"], path);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("unjudged");
    expect(existsSync(dir)).toBe(true);
    expect(
      (await jj(["--ignore-working-copy", "workspace", "list"], path)).out,
    ).toContain("ws_rollback");
    setRecords([]);
  });
});

import * as stateFs from "node:fs/promises";
import { tmpdir as stateTmpdir } from "node:os";
import { stateDir as resolvedStateDir, stateRefusal } from "#src/state-dir.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

test("single state directory precedence and retired startup checks preserve data", async () => {
  const root = await stateFs.mkdtemp(
    join(stateTmpdir(), "agx-state-contract-"),
  );
  await using _cleanup = {
    [Symbol.asyncDispose]: async () =>
      stateFs.rm(root, { recursive: true, force: true }),
  };
  {
    const env = { HOME: root, XDG_STATE_HOME: "", AGX_STATE_DIR: "" };
    expect(resolvedStateDir(env)).toBe(join(root, ".local/state/agx"));
    expect(resolvedStateDir({ ...env, XDG_STATE_HOME: root })).toBe(
      join(root, "agx"),
    );
    const explicit = join(root, "custom");
    expect(
      resolvedStateDir({
        ...env,
        XDG_STATE_HOME: root,
        AGX_STATE_DIR: explicit,
      }),
    ).toBe(explicit);
    expect(await stateRefusal(env)).toBeUndefined();
    await stateFs.mkdir(join(root, "agx-next"));
    await stateFs.writeFile(join(root, "agx-next/sentinel"), "unchanged");
    const migrationEnv = { ...env, XDG_STATE_HOME: root };
    expect(await stateRefusal(migrationEnv)).toBeUndefined();
    expect(
      await stateRefusal({ ...migrationEnv, AGX_STATE_DIR: explicit }),
    ).toBeUndefined();
    for (const override of [
      {},
      { AGX_NEXT_STATE_DIR: "" },
      { AGX_NEXT_STATE_DIR: "retired" },
    ]) {
      const child = Bun.spawn(
        [process.execPath, join(REPO_ROOT, "tools/agx-ws/src/ws.ts"), "--help"],
        {
          env: { ...stateTestEnv(), ...migrationEnv, ...override },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 240_000,
        },
      );
      const [out, err, code] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      expect(code).toBe(0);
      expect(out).not.toBe("");
      expect(err).toBe("");
    }
    expect(
      await stateFs.readFile(join(root, "agx-next/sentinel"), "utf8"),
    ).toBe("unchanged");
    expect(await stateFs.readdir(root)).toStrictEqual(["agx-next"]);
    await stateFs.mkdir(join(root, "agx"));
    expect(await stateRefusal(migrationEnv)).toBeUndefined();
  }
});

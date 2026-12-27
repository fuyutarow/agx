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
  for (const state of [
    "unjudged",
    "unjudged-for-long",
    "unjudged-for-long-pending",
    "accepted-pending",
    "accepted-landed",
    "rejected",
    "running",
  ] as const) {
    test(`rm: ${state} run gates forget and directory removal`, async () => {
      const path = await repo('trunk = "main"\n');
      setRecords([]);
      expect((await ws(["add", "guarded"], path)).code).toBe(0);
      const dir = wsDir(path, "guarded");
      const main = (
        await jj(["log", "--no-graph", "-r", "main", "-T", "commit_id"], path)
      ).out.trim();
      let commit = main;
      if (state.endsWith("-pending")) {
        // Content in the current working-copy chain must survive.
        await Bun.write(join(dir, "pending.txt"), "unlanded\n");
        commit = (
          await jj(["log", "--no-graph", "-r", "@", "-T", "commit_id"], dir)
        ).out.trim();
      }
      let decision: string | undefined;
      if (state.startsWith("accepted")) decision = "accept";
      if (state === "rejected") decision = "reject";
      setRecords([
        {
          id: "latest",
          started_at: "2026-10-23T01:00:00Z",
          state: state === "running" ? "running" : "ended",
          ended_at:
            state === "unjudged"
              ? Temporal.Now.instant().toString()
              : "2020-01-01T00:00:00Z",
          outcome: "ok",
          workspace: dir,
          judgment: decision === undefined ? null : { decision },
          end_commit: commit,
        },
      ]);
      const allowed = [
        "accepted-landed",
        "rejected",
        "unjudged-for-long",
      ].includes(state);
      const result = await ws(["rm", "guarded"], path);
      expect(result.code, result.out + result.err).toBe(allowed ? 0 : 1);
      expect(existsSync(dir), result.out + result.err).toBe(!allowed);
      const names = (
        await jj(["--ignore-working-copy", "workspace", "list"], path)
      ).out;
      expect(names.includes("ws_guarded:")).toBe(!allowed);
      let reason = "unlanded";
      if (state === "unjudged") reason = "unjudged";
      if (state === "running") reason = "live or continuing";
      if (!allowed) expect(result.out + result.err).toContain(reason);
      setRecords([]);
    });
  }

  test("rm names ignored files and takes them along", async () => {
    const path = await repo('trunk = "main"\n');
    await Bun.write(join(path, ".gitignore"), "*.key\n");
    expect((await jj(["commit", "-m", "ignore keys"], path)).code).toBe(0);
    expect((await jj(["bookmark", "set", "main", "-r", "@-"], path)).code).toBe(
      0,
    );
    setRecords([]);
    expect((await ws(["add", "keyed"], path)).code).toBe(0);
    const dir = wsDir(path, "keyed");
    await Bun.write(join(dir, "only.key"), "secret\n");
    const removed = await ws(["rm", "keyed"], path);
    expect(removed.code, removed.err).toBe(0);
    expect(removed.err).toContain(
      "ws: ws_keyed takes 1 ignored files along: only.key (7 bytes)",
    );
    expect(existsSync(dir)).toBe(false);
  });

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

  test("accepted inventory without end_commit permits an empty child of trunk", async () => {
    const path = await repo('trunk = "main"\n');
    setRecords([]);
    expect((await ws(["add", "ancestry"], path)).code).toBe(0);
    const dir = wsDir(path, "ancestry");
    setRecords([
      {
        id: "accepted",
        state: "ended",
        workspace: dir,
        judgment: { decision: "accept" },
      },
    ]);
    const removed = await ws(["rm", "ancestry"], path);
    expect(removed.code, removed.err).toBe(0);
    expect(existsSync(dir)).toBe(false);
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

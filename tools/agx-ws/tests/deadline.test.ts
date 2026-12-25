import { Result } from "better-result";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const deadline = join(REPO_ROOT, "tools/agx-ws/src/deadline.ts");
const ws = join(REPO_ROOT, "tools/agx-ws/src/ws.ts");

async function run(cmd: string[], cwd: string, env = process.env) {
  const signal = AbortSignal.timeout(60_000);
  const child = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
    killSignal: "SIGKILL",
  });
  const [out, err, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(signal.aborted, out + err).toBe(false);
  return { out, err, code };
}

test("whole-command deadline stays alive at a non-subprocess await after the final step", async () => {
  const result = await run(
    [
      process.execPath,
      "-e",
      `import {runAddCommand, enterStep} from ${JSON.stringify(deadline)};
await runAddCommand(async () => {
  enterStep("after final step");
  await Bun.sleep(600_000);
});`,
    ],
    tmpdir(),
    { ...stateTestEnv(), WS_ADD_TIMEOUT_MS: "50" },
  );
  expect(result.code).toBe(124);
  expect(result.out).toBe("");
  expect(result.err).toContain(
    "whole-command deadline exceeded after 50ms in step: after final step",
  );
});

test("successful command flushes both pipes and exits despite a leftover referenced handle", async () => {
  const result = await run(
    [
      process.execPath,
      "-e",
      `import {runAddCommand} from ${JSON.stringify(deadline)};
await runAddCommand(async () => {
  setInterval(() => {}, 10000);
  process.stdout.write("o".repeat(262144));
  process.stderr.write("e".repeat(262144));
});`,
    ],
    tmpdir(),
    { ...stateTestEnv(), WS_ADD_TIMEOUT_MS: "30000" },
  );
  expect(result.code).toBe(0);
  expect(result.out).toBe("o".repeat(262144));
  expect(result.err).toBe("e".repeat(262144));
});

test.each(["readiness", "lock"])(
  "agx ws add whole-command deadline identifies %s on stderr",
  async (stage) => {
    const root = await mkdtemp(join(tmpdir(), "ws-command-deadline-"));
    const checked = await Result.tryPromise(async () => {
      const repo = join(root, "repo");
      const bin = join(root, "bin");
      await mkdir(bin);
      await Bun.write(
        join(bin, "stat"),
        '#!/usr/bin/env bun\nprocess.stdout.write("ext4\\n");\n',
      );
      await chmod(join(bin, "stat"), 0o755);
      const env = {
        ...stateTestEnv(),
        PATH: `${bin}:${process.env["PATH"]}`,
        JJ_USER: "test",
        JJ_EMAIL: "test@example.com",
        RIP_GRAVEYARD: join(root, "graveyard"),
        AGX_STATE_DIR: join(root, "state"),
      };
      const init = await run(["jj", "git", "init", repo], root, env);
      expect(init.code, init.err).toBe(0);
      const alias = await run(
        [
          "jj",
          "config",
          "set",
          "--repo",
          'revset-aliases."trunk()"',
          "bookmarks(main)",
        ],
        repo,
        env,
      );
      expect(alias.code, alias.err).toBe(0);
      await Bun.write(
        join(repo, "agx.toml"),
        'schema = 1\n[ws]\nready = ["exec sleep 600"]\n',
      );
      const committed = await run(["jj", "commit", "-m", "base"], repo, env);
      expect(committed.code, committed.err).toBe(0);
      const main = await run(
        ["jj", "bookmark", "create", "main", "-r", "@-"],
        repo,
        env,
      );
      expect(main.code, main.err).toBe(0);
      if (stage === "lock") {
        await mkdir(`${repo}.ws.lock`);
        await Bun.write(
          join(`${repo}.ws.lock`, "owner.json"),
          JSON.stringify({
            pid: process.pid,
            host: hostname(),
            what: "deadline fixture",
            since: Temporal.Now.instant().toString(),
          }),
        );
      }
      const step =
        stage === "lock"
          ? "acquire workspace store lock"
          : "sh -c exec sleep 600";
      // How long the command takes to reach the step is the machine's affair: a deadline before it names an earlier step.
      let reached = "";
      for (const ms of [2_000, 8_000, 30_000]) {
        const result = await run(
          [process.execPath, ws, "add", `deadline-${ms}`, "--repo", repo],
          repo,
          { ...env, WS_ADD_TIMEOUT_MS: String(ms) },
        );
        expect(result.code, result.err).toBe(124);
        expect(result.out).toBe("");
        expect(result.err).toContain(
          `whole-command deadline exceeded after ${ms}ms in step:`,
        );
        reached = result.err;
        if (reached.includes(step)) break;
      }
      expect(reached).toContain(step);
    });
    await rm(root, { recursive: true, force: true });
    expect(
      checked.isOk(),
      checked.isOk() ? undefined : String(checked.error.cause),
    ).toBe(true);
  },
);

test.each(["0", "-1", "NaN", "Infinity", "2147483648"])(
  "invalid whole-command deadline %s fails before work",
  async (timeout) => {
    const result = await run(
      [process.execPath, ws, "add", "deadline"],
      tmpdir(),
      {
        ...stateTestEnv(),
        WS_ADD_TIMEOUT_MS: timeout,
      },
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain(
      "WS_ADD_TIMEOUT_MS must be a positive integer",
    );
  },
);

// The shared preload still injects retired configuration; isolate refusal tests.
function stateTestEnv(): NodeJS.ProcessEnv {
  const env = { ...subprocessEnvironment() };
  delete env["AGX_NEXT_STATE_DIR"];
  env["JJ_CONFIG"] = "";
  return env;
}

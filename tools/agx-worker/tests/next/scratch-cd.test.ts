import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { ticketContext } from "#src/next/ticket-home.ts";
import { prepareTicketRepo } from "#tests/ticket-repo.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { startFakeJev } from "#tests/fake-jev.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

// Acceptance routes through Jev; a loopback fake keeps the test off the real service.
const jev = startFakeJev();
afterAll(async () => jev.stop());
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map(async (root) => rm(root, { recursive: true, force: true })),
  );
});

test.each([
  ["scratch", false],
  ["scratch", true],
  ["git", false],
  ["jj", false],
] as const)(
  "repository ticket with %s --cd records worker provenance (failed check: %s)",
  async (kind, failed) => {
    const root = await mkdtemp(join(tmpdir(), "agx-scratch-cd-"));
    roots.push(root);
    const repository = join(root, "tickets-repo");
    const cwd = join(root, "worker");
    await mkdir(repository);
    await mkdir(cwd);
    await prepareTicketRepo(repository);
    if (kind === "git") await prepareTicketRepo(cwd, "worker-tickets");
    if (kind === "jj") {
      const child = Bun.spawn(["jj", "git", "init", "."], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 240_000,
      });
      const [exit, , err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, err).toBe(0);
    }
    const workerContext = await ticketContext(cwd);
    expect(workerContext.isOk()).toBe(true);
    if (workerContext.isErr()) return;
    const ticket = join(repository, "scratch.md");
    const verify = ["pwd", "test -s work.txt", failed ? "false" : "true"];
    await writeFile(
      ticket,
      `+++\nschema = 2\nname = "scratch"\noutcome = "write survey data"\nwrites = ["work.txt"]\nverify = ${JSON.stringify(verify)}\npremises = ["file:input.txt"]\n[proposition]\nid = "SCRATCH"\nclaim = "scratch cwd works"\nrefuted_by = "run fails or provenance is wrong"\n+++\nSurvey data.\n`,
    );
    await writeFile(join(cwd, "input.txt"), "survey input\n");
    const hostPath = join(root, "host.toml");
    if (kind === "git")
      await writeFile(
        hostPath,
        'schema = 1\nunsandboxed_reason = "fixture isolation"\n',
      );
    const state = join(root, "state");
    const child = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tools/agx-worker/src/next/cli.ts"),
        "run",
        ticket,
        "--cd",
        cwd,
      ],
      {
        env: {
          ...subprocessEnvironment(),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          AGX_STATE_DIR: state,
          XDG_STATE_HOME: join(root, "xdg-state"),
          AGX_CODEX_HOST_FILE: hostPath,
          AGX_WORKER_BIN: join(import.meta.dir, "fixtures/outcome-worker.ts"),
          AGX_OUTCOME_FIXTURE: "ok",
          JEV_URL: jev.url,
          TYPESAFE_API_KEY: "test-key",
          AGX_CONFIG: join(
            REPO_ROOT,
            "tools/agx-worker/src/roster/policy.example.toml",
          ),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 240_000,
      },
    );
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, `${out}\n${err}`).toBe(0);
    const receipt = jsonOf(z.looseObject({ outcome: z.string() })).safeParse(
      out,
    );
    expect(receipt.success).toBe(true);
    if (!receipt.success) return;
    expect(receipt.data.outcome).toBe(failed ? "verify-failed" : "ok");
    const events = (await readFile(join(state, "records.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .flatMap((line) => {
        const parsed = jsonOf(z.record(z.string(), z.unknown())).safeParse(
          line,
        );
        expect(parsed.success).toBe(true);
        return parsed.success ? [parsed.data] : [];
      });
    const started = events.find((event) => event["kind"] === "started");
    expect(started).toBeDefined();
    expect(started?.["cwd"]).toBe(cwd);
    expect(started?.["workspace"]).toBe(cwd);
    expect(started?.["route"]).toBeString();
    expect(started?.["model"]).toBeString();
    expect(started?.["effort"]).toBeString();
    expect(started?.["sandbox_effective"]).toBe(
      kind === "git" ? "danger-full-access" : "workspace-write",
    );
    expect(started?.["sandbox_effective_source"]).toBe(
      kind === "git"
        ? `host declaration: ${hostPath}: fixture isolation`
        : "built-in default",
    );
    if (kind === "scratch") {
      expect(started).not.toHaveProperty("base_rev");
      expect(started?.["premise_commits"]).toStrictEqual([]);
      expect(err).toContain("no repository");
    } else {
      expect(started?.["base_rev"]).toBe(workerContext.value.base_rev);
      expect(started?.["base_rev"]).toMatch(/^[a-f0-9]{40}$/u);
      expect(started?.["premise_commits"]).toStrictEqual([
        { premise: "file:input.txt", commit: workerContext.value.base_rev },
      ]);
    }
    const ended = z
      .looseObject({
        outcome: z.string(),
        changed_files: z.number(),
        verify: z.array(z.object({ exit: z.number(), log_path: z.string() })),
      })
      .safeParse(events.find((event) => event["kind"] === "ended"));
    expect(ended.success).toBe(true);
    if (!ended.success) return;
    expect(ended.data.outcome).toBe(receipt.data.outcome);
    expect(ended.data.changed_files).toBe(1);
    expect(ended.data.verify.map((check) => check.exit)).toStrictEqual([
      0,
      0,
      failed ? 1 : 0,
    ]);
    const pwd = ended.data.verify.at(0);
    expect(pwd).toBeDefined();
    if (pwd === undefined) return;
    expect(await readFile(pwd.log_path, "utf8")).toBe(`${cwd}\n`);
    expect(await readFile(join(cwd, "work.txt"), "utf8")).toContain(
      "changed by ok",
    );
    expect(await Bun.file(join(repository, "work.txt")).exists()).toBe(false);
  },
);

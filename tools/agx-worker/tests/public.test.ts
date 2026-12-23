import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { loadRoster, ROUTING_OBJECTIVE } from "#src/roster/index.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";

const ENTRY = fileURLToPath(new URL("../src/next/cli.ts", import.meta.url));
const FullRosterView = jsonOf(z.looseObject({ objective: z.string() }));
const SelectedRow = jsonOf(
  z.looseObject({
    id: z.string(),
    route: z.enum(["codex", "claude-session", "claude-api"]),
  }),
);

async function invoke(...args: string[]) {
  const child = Bun.spawn([process.execPath, ENTRY, ...args], {
    env: {
      ...subprocessEnvironment(),
      AGX_CONFIG: new URL("../src/roster/policy.example.toml", import.meta.url)
        .pathname,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("agx worker roster --json prints the validated roster value", async () => {
  const loaded = await loadRoster({
    policyPath: new URL("../src/roster/policy.example.toml", import.meta.url)
      .pathname,
  });
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;

  const result = await invoke("roster", "--json");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const parsed = FullRosterView.safeParse(result.stdout);
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    expect(parsed.data).toStrictEqual({
      ...loaded.value.roster,
      objective: ROUTING_OBJECTIVE,
      policy: loaded.value.policy,
    });
    expect(parsed.data.objective).toBe(ROUTING_OBJECTIVE);
    expect(parsed.data).toMatchObject(loaded.value.roster);
  }
});

test("roster TICKET emits one selected row without starting a worker or changing records", async () => {
  const loaded = await loadRoster({
    policyPath: new URL("../src/roster/policy.example.toml", import.meta.url)
      .pathname,
  });
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;
  expect(loaded.value.roster.choice.length).toBeGreaterThan(0);
  const root = await mkdtemp(join(tmpdir(), "agx-roster-filter-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: async () =>
      rm(root, { recursive: true, force: true }),
  };
  const ticket = join(root, "fixture.md");
  await writeFile(
    ticket,
    '+++\nschema = 2\nname = "filter"\nwrites = []\noutcome = "select a worker"\n[proposition]\nid = "FILTER"\nclaim = "one row"\nrefuted_by = "multiple rows"\n+++\n',
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({ answers: { worker: { choice: "mechanical" } } }),
  });
  await using _server = {
    [Symbol.asyncDispose]: async () => {
      await server.stop(true);
    },
  };
  const child = Bun.spawn([process.execPath, ENTRY, "roster", ticket], {
    env: {
      ...subprocessEnvironment(),
      HOME: root,
      AGX_STATE_DIR: join(root, "state"),
      AGX_CONFIG: new URL("../src/roster/policy.example.toml", import.meta.url)
        .pathname,
      JEV_URL: server.url.href,
      TYPESAFE_API_KEY: "fixture",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [out, err, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(exit, err).toBe(0);
  expect(err).toBe("");
  expect(out.trim().split("\n")).toHaveLength(1);
  const parsed = SelectedRow.safeParse(out);
  expect(parsed.success).toBe(true);
  if (parsed.success) {
    const selectedRow = loaded.value.roster.choice.find(
      (row) => row.id === parsed.data.id,
    );
    expect(selectedRow).toBeDefined();
    if (selectedRow !== undefined)
      expect(parsed.data).toStrictEqual(selectedRow);
  }
  expect(await Bun.file(join(root, "state/records.jsonl")).exists()).toBe(
    false,
  );
});

test("renamed worker CLI reads pre-rename records byte for byte", async () => {
  const root = await mkdtemp(join(tmpdir(), "agx-record-compat-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: async () =>
      rm(root, { recursive: true, force: true }),
  };
  const original = await Bun.file(
    join(import.meta.dir, "next/fixtures/lost-race-records.jsonl"),
  ).text();
  const path = join(root, "records.jsonl");
  await writeFile(path, original);
  const child = Bun.spawn([process.execPath, ENTRY, "ls", "--all", "--json"], {
    env: {
      ...subprocessEnvironment(),
      AGX_CONFIG: new URL("../src/roster/policy.example.toml", import.meta.url)
        .pathname,
      AGX_STATE_DIR: root,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [out, err, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(exit, err).toBe(0);
  const rows = jsonOf(
    z.array(z.looseObject({ id: z.string(), state: z.string() })),
  ).safeParse(out);
  expect(rows.success).toBe(true);
  if (rows.success) {
    expect(rows.data).toHaveLength(5);
    expect(rows.data.every((row) => row.state === "ended")).toBe(true);
  }
  expect(await Bun.file(path).text()).toBe(original);
});

test("missing policy refuses with one line naming the path and example", async () => {
  const root = await mkdtemp(join(tmpdir(), "agx-missing-policy-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: async () =>
      rm(root, { recursive: true, force: true }),
  };
  const policyPath = join(root, "missing.toml");
  const child = Bun.spawn([process.execPath, ENTRY, "roster", "--json"], {
    env: { ...subprocessEnvironment(), AGX_CONFIG: policyPath },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expect(exit).toBe(1);
  expect(stdout).toBe("");
  expect(stderr.trim().split("\n")).toHaveLength(1);
  expect(stderr).toContain(policyPath);
  expect(stderr).toContain("policy.example.toml");
});

import { jsonOf, z } from "@agx/shared/zod.ts";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "#package.json" with { type: "json" };
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const entry = join(REPO_ROOT, "tools/agx/src/agx.ts");
async function fixture() {
  const bin = await mkdtemp(join(tmpdir(), "agx-path-"));
  for (const tool of ["worker", "ws", "ticket", "status"]) {
    const path = join(bin, `agx-${tool}`);
    await writeFile(
      path,
      `#!${process.execPath}\nif(process.argv[2]==="--help") { process.stdout.write("agx-${tool} v99.0.0\\n\\n${tool} description from owner\\n"); process.exitCode=Number(process.env.FAKE_EXIT ?? 0); } else { process.stdout.write(JSON.stringify({tool:${JSON.stringify(tool)},args:process.argv.slice(2)})+"\\n"); process.exitCode=Number(process.env.FAKE_EXIT ?? 0); }\n`,
    );
    await chmod(path, 0o755);
  }
  return {
    bin,
    async [Symbol.asyncDispose]() {
      await rm(bin, { recursive: true, force: true });
    },
  };
}
async function run(bin: string, args: string[], exit = 0) {
  const child = Bun.spawn([process.execPath, entry, ...args], {
    env: { ...subprocessEnvironment(), PATH: bin, FAKE_EXIT: String(exit) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}
test("suite forwards exact argv through PATH and preserves exit status", async () => {
  await using f = await fixture();
  for (const [tool, args] of [
    ["worker", ["ls"]],
    ["ws", ["ls"]],
    ["status", ["--json", "a b.md", "--", "-Z", "雪"]],
  ] as const) {
    const result = await run(f.bin, [tool, ...args], 37);
    expect(result.stderr).toBe("");
    expect(decode(result.stdout)).toStrictEqual({ tool, args: [...args] });
    expect(result.code).toBe(37);
  }
  const raw = ["run", "a b.md", "--", "-Z", "雪"];
  const result = await run(f.bin, ["worker", ...raw], 23);
  expect(decode(result.stdout)).toStrictEqual({ tool: "worker", args: raw });
  expect(result.code).toBe(23);
});
test.each([
  "run",
  "dispatch",
  "check",
  "ls",
  "judge",
  "stats",
  "roster",
  "jev",
  "unknown",
  "change",
  "constructor",
  "__proto__",
  "retired-tool",
  "agx-run",
])("suite rejects '%s' without dispatching", async (verb) => {
  await using f = await fixture();
  const result = await run(f.bin, [verb, "ticket.md"], 19);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    `agx: unknown command ${JSON.stringify(verb)}; use agx --help to list valid commands\n`,
  );
});
test("agx msg is retired: exits non-zero naming Reason Network and never dispatches", async () => {
  await using f = await fixture();
  // Even with an agx-msg executable on PATH the dispatcher must not forward to it.
  const stale = join(f.bin, "agx-msg");
  await writeFile(
    stale,
    `#!${process.execPath}\nprocess.stdout.write("dispatched\\n");\n`,
  );
  await chmod(stale, 0o755);
  const result = await run(f.bin, [
    "msg",
    "send",
    "--from",
    "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "--to",
    "claude:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    "--message",
    "hello",
  ]);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("agx msg is retired");
  expect(result.stderr).toContain("send_message");
  expect(result.stderr).toContain("list_team");
  expect(result.stderr).toContain("reason-network send <address> <message>");
  expect(result.stderr).toContain("reason-network who");
  const help = await run(f.bin, ["-h"]);
  expect(help.stdout).not.toMatch(/^ {2}msg /mu);
  expect(help.stdout).not.toContain("agx msg send");
});
test("suite owns its version and takes descriptions from PATH tools", async () => {
  await using f = await fixture();
  for (const flag of ["-V", "--version"]) {
    const result = await run(f.bin, [flag]);
    expect(result.stdout).toBe(`agx ${pkg.version}\n`);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  }
  const help = await run(f.bin, ["-h"]);
  expect(help.code).toBe(0);
  expect(help.stdout).not.toContain("99.0.0");
  for (const tool of ["worker", "ticket", "ws", "status"])
    expect(help.stdout).toContain(`  ${tool}  ${tool} description from owner`);
  expect(help.stdout).not.toContain("  change ");
});
test("driving-agx stays version-independent and points to installed help", async () => {
  const skill = await Bun.file(
    join(REPO_ROOT, "skills/driving-agx/SKILL.md"),
  ).text();
  expect(skill).not.toMatch(/\b\d+\.\d+(?:\.\d+)?\b/u);
  expect(skill).not.toMatch(/--(?!help\b)[a-z][a-z0-9-]*/u);
  expect(skill).not.toMatch(/\b(?:verdict|young|keep|collected|FAILED)\b/iu);

  await using f = await fixture();
  const help = await run(f.bin, ["--help"]);
  expect(help.code).toBe(0);
  for (const command of [
    "agx --help",
    "agx <tool> --help",
    "agx <tool> <command> --help",
  ]) {
    expect(skill).toContain(command);
    expect(help.stdout).toContain(command);
  }
  for (const match of skill.matchAll(/`(agx [^`]+)`/gu)) {
    expect(help.stdout).toContain(String(match[1]));
  }
});
test("suite forwards ticket --help text and preserves exit status", async () => {
  await using f = await fixture();
  // Only --help used by suite discovery is special in these fake bins.
  const result = await run(f.bin, ["ticket", "--help"], 37);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("ticket description from owner");
  expect(result.code).toBe(37);
});
test("suite source contains only dispatch and discovery, with no owner modules", async () => {
  const source = await Bun.file(entry).text();
  expect(source).not.toMatch(
    /records\.jsonl|XDG_STATE|AGX_STATE|writeFile|mkdir|fileURLToPath/u,
  );
  expect(source).not.toMatch(
    /from\s+["'][^"']*agx-(?:worker|ws|ticket|status|msg)/u,
  );
});

function decode(text: string) {
  const parsed = jsonOf(
    z.object({ tool: z.string(), args: z.array(z.string()) }),
  ).safeParse(text);
  expect(parsed.success).toBe(true);
  return parsed.success ? parsed.data : undefined;
}

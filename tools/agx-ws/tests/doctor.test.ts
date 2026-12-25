import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorFindings, type DoctorWorkspaceRow } from "#src/doctor.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const scratch = await mkdtemp(join(tmpdir(), "ws-doctor-root-"));
afterAll(async () => rm(scratch, { recursive: true, force: true }));
const cli = join(REPO_ROOT, "tools/agx-ws/src/ws.ts");

test("unset repository override reads strict L2 config; an override bypasses it", async () => {
  const configHome = join(scratch, "config");
  await mkdir(join(configHome, "agx/repos"), { recursive: true });
  await writeFile(join(configHome, "agx/repos/example.toml"), "schema = 42\n");
  const source = `import { doctorInventory } from ${JSON.stringify(join(REPO_ROOT, "tools/agx-ws/src/doctor.ts"))}; const result = await doctorInventory(process.argv[1]); console.log(JSON.stringify(result.isOk() ? { ok: true, value: result.value } : { ok: false, error: result.error.message }));`;
  const inventoryWith = async (root: string | undefined) => {
    const child = Bun.spawn([process.execPath, "-e", source, scratch], {
      env: {
        ...subprocessEnvironment({
          HOME: scratch,
          XDG_STATE_HOME: join(scratch, "state"),
          AGX_STATE_DIR: join(scratch, "state", "agx"),
        }),
        AGX_REPOS_ROOT: root,
        XDG_CONFIG_HOME: configHome,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, err, code };
  };
  const unset = await inventoryWith(undefined);
  expect(unset.code, unset.err).toBe(0);
  expect(unset.out).toContain('"ok":false');
  expect(unset.out).toContain("example.toml");
  const overridden = await inventoryWith(join(scratch, "empty"));
  expect(overridden.code, overridden.err).toBe(0);
  expect(overridden.out.trim()).toBe('{"ok":true,"value":[]}');
});

test("retired repository overrides fail with exit 2 even when empty or paired with the replacement", async () => {
  for (const name of ["AGX_DOCTOR_HOME", "AGX_DOCTOR_WORKSPACE"]) {
    for (const [value, replacement] of [
      ["", undefined],
      ["", scratch],
      [scratch, undefined],
      [scratch, scratch],
    ]) {
      const child = Bun.spawn([process.execPath, cli, "doctor"], {
        env: {
          ...subprocessEnvironment({
            HOME: scratch,
            XDG_STATE_HOME: join(scratch, "state"),
            AGX_STATE_DIR: join(scratch, "state", "agx"),
          }),
          [name]: value,
          AGX_REPOS_ROOT: replacement,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 240_000,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code).toBe(2);
      expect(out).toBe("");
      expect(err.trim().split("\n")).toHaveLength(1);
      expect(err).toContain(name);
      expect(err).toContain("AGX_REPOS_ROOT");
    }
  }
});

function row(
  verdict: string,
  kind: "ws" | "outside",
  recorded: boolean,
): DoctorWorkspaceRow {
  return {
    repo: "/fixture/repo",
    dir: "/fixture/repo.ws/ws_work",
    name: "ws_work",
    kind,
    recorded,
    ageMs: 73 * 60 * 60 * 1000,
    classification: {
      verdict,
      collect: ["empty", "landed", "abandoned", "land-temp"].includes(verdict),
      change: "abc",
      age: "4 days",
      reason: "fixture",
    },
  };
}

test("workspace findings omit only timer-eligible classes and retain owner actions", () => {
  for (const verdict of ["empty", "landed"]) {
    expect(doctorFindings([row(verdict, "ws", true)])).toStrictEqual([]);
    expect(doctorFindings([row(verdict, "ws", false)])).toHaveLength(1);
  }
  for (const kind of ["ws", "outside"] as const) {
    expect(doctorFindings([row("abandoned", kind, true)]).join("\n")).toContain(
      "\tabandoned\t",
    );
    expect(doctorFindings([row("unlanded", kind, true)]).join("\n")).toContain(
      "\tunlanded-72h\t",
    );
    expect(doctorFindings([row("stale", kind, true)]).join("\n")).toContain(
      "\tstale\t",
    );
    for (const verdict of ["kept", "keep", "land-temp"])
      expect(doctorFindings([row(verdict, kind, true)])).toStrictEqual([]);
  }
});

test("recent recorded workspaces cannot emit landing findings, but retain stale and abandoned actions", () => {
  const recent = (
    verdict: string,
    kind: "ws" | "outside" = "ws",
    recorded = true,
  ) => ({
    ...row(verdict, kind, recorded),
    ageMs: 72 * 60 * 60 * 1000,
  });
  for (const verdict of [
    "empty",
    "landed",
    "unlanded",
    "no trunk",
    "keep",
    "kept",
    "land-temp",
  ])
    expect(doctorFindings([recent(verdict)])).toStrictEqual([]);
  for (const verdict of ["stale", "abandoned"])
    expect(doctorFindings([recent(verdict)])).toHaveLength(1);
  expect(doctorFindings([recent("empty", "ws", false)])).toHaveLength(1);
});

test("registered paths contain exactly L2 roots, independent of cwd and retired registry files", async () => {
  const configHome = join(scratch, "registered-config");
  const directory = join(configHome, "agx/repos");
  await mkdir(directory, { recursive: true });
  const roots = [join(scratch, "alpha"), join(scratch, "beta")];
  const source = `import { registeredRepoPaths } from ${JSON.stringify(join(REPO_ROOT, "tools/agx-ws/src/workspace.ts"))}; console.log(JSON.stringify((await registeredRepoPaths()).unwrapOr(null)));`;
  const read = async () => {
    const child = Bun.spawn([process.execPath, "-e", source], {
      cwd: scratch,
      env: {
        ...subprocessEnvironment({
          HOME: scratch,
          XDG_STATE_HOME: join(scratch, "state"),
          AGX_STATE_DIR: join(scratch, "state", "agx"),
        }),
        XDG_CONFIG_HOME: configHome,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
    });
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, err).toBe(0);
    return out.trim();
  };
  await mkdir(join(scratch, "presets"), { recursive: true });
  await writeFile(
    join(scratch, "presets/consumers.toml"),
    "invalid legacy registry",
  );
  expect(await read()).toBe("[]");
  for (const [index, root] of roots.entries())
    await writeFile(
      join(directory, `repo-${index}.toml`),
      `schema = 1\nroot = ${JSON.stringify(root)}\n`,
    );
  expect(await read()).toBe(JSON.stringify(roots));
});

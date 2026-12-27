import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const scratch = await mkdtemp(join(tmpdir(), "ws-doctor-root-"));
afterAll(async () => rm(scratch, { recursive: true, force: true }));
const cli = join(REPO_ROOT, "tools/agx-ws/src/ws.ts");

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
    }
  }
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

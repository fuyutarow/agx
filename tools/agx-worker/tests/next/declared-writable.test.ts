import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  externalVcsStores,
  inspectSandboxNeeds,
} from "#src/next/sandbox-needs.ts";
import {
  claudeWorkspaceWriteSettings,
  workerWritableRoots,
} from "#src/workers/environment.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map(async (root) => rm(root, { recursive: true, force: true })),
  );
});

/** An agx workspace of a colocated jj repo: `.jj/repo` points at main, whose store names main/.git. */
async function colocatedWorkspace() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "agx-declared-writable-")),
  );
  roots.push(root);
  const main = join(root, "main");
  const workspace = join(root, "main.ws", "ws_x");
  await mkdir(join(main, ".jj", "repo", "store"), { recursive: true });
  await mkdir(join(main, ".git"));
  await writeFile(
    join(main, ".jj", "repo", "store", "git_target"),
    "../../../.git",
  );
  await mkdir(join(workspace, ".jj"), { recursive: true });
  await writeFile(join(workspace, ".jj", "repo"), "../../../main/.jj/repo");
  return { main, workspace };
}

test("a jj workspace's external stores include the git directory its store exports to", async () => {
  const { main, workspace } = await colocatedWorkspace();
  expect(await externalVcsStores(workspace)).toStrictEqual([
    join(main, ".jj", "repo"),
    join(main, ".git"),
  ]);
});

test("declaring write_vcs_store removes the warning and the refusal under workspace-write only", async () => {
  const { workspace } = await colocatedWorkspace();
  const undeclared = await inspectSandboxNeeds(
    workspace,
    "workspace-write",
    ["src/**"],
    ["jj commit -m x"],
  );
  expect(undeclared.warnings).toHaveLength(2);
  expect(undeclared.warnings[0]).toContain(
    "or agx.toml [worker] write_vcs_store = true (workspace-write)",
  );
  expect(undeclared.refusals).toHaveLength(2);
  expect(undeclared.refusals[0]).toContain("[worker] write_vcs_store = true");

  const declared = await inspectSandboxNeeds(
    workspace,
    "workspace-write",
    ["src/**"],
    ["jj commit -m x"],
    [],
    { writeVcsStore: true },
  );
  expect(declared).toStrictEqual({ warnings: [], refusals: [] });

  const readOnly = await inspectSandboxNeeds(
    workspace,
    "read-only",
    [],
    ["jj commit -m x"],
    [],
    { writeVcsStore: true },
  );
  expect(readOnly.warnings).toHaveLength(2);
  expect(readOnly.warnings[0]).not.toContain("write_vcs_store");
  expect(readOnly.refusals).toHaveLength(2);
});

test("declared roots reach both routes' writable lists", () => {
  const declared = ["/srv/store/.jj/repo", "/home/u/.cache/firedancer"];
  const source = { HOME: "/home/u" };
  const codex = workerWritableRoots({ runDir: "/run/r", source, declared });
  expect(codex.slice(-2)).toStrictEqual(declared);
  const claude = claudeWorkspaceWriteSettings({
    runDir: "/run/r",
    runTemp: "/run/t",
    source,
    declared,
  }).sandbox.filesystem.allowWrite;
  expect(claude.slice(-2)).toStrictEqual(declared);
  expect(workerWritableRoots({ runDir: "/run/r", source })).not.toContain(
    declared[0],
  );
});

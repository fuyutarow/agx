#!/usr/bin/env bun
// `bun lint` on the tree that a commit would make: the base with only the selected paths of the snapshot laid over it.
// The whole tree is linted, not the changed files alone, because a changed type can break a file that did not change.
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  jjCandidate,
  jjChanged,
  jjContext,
  jjExport,
} from "#tools/jj-precommit.ts";

/** The installed packages, with the workspace's own packages taken from the tree instead of the working copy. */
async function linkModules(root: string, tree: string): Promise<void> {
  const modules = join(root, "node_modules");
  const names = await readdir(modules);
  const entries = await Promise.all(
    names.map(async (name) =>
      name.startsWith("@")
        ? (await readdir(join(modules, name))).map((sub) => join(name, sub))
        : [name],
    ),
  );
  await Promise.all(
    entries.flat().map(async (name) => {
      const target = await realpath(join(modules, name));
      const inside = relative(join(root, "tools"), target);
      const link = join(tree, "node_modules", name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(
        inside.startsWith("..") ? target : join(tree, "tools", inside),
        link,
      );
    }),
  );
}

async function main(): Promise<number> {
  const context = jjContext();
  if (context === undefined) {
    process.stderr.write(
      "lint-staged: only mise run commit calls this; mise run lint checks the working copy\n",
    );
    return 2;
  }
  if (jjChanged(context).every((path) => path.endsWith(".md"))) return 0;
  const tree = await mkdtemp(join(tmpdir(), "lint-staged-"));
  await using _tree = {
    [Symbol.asyncDispose]: async () =>
      rm(tree, { recursive: true, force: true }),
  };
  jjExport(context, tree, jjCandidate(context));
  await linkModules(context.root, tree);
  const child = Bun.spawn([process.execPath, "lint"], {
    cwd: tree,
    stdout: "inherit",
    stderr: "inherit",
    timeout: 120_000,
  });
  return await child.exited;
}

process.exitCode = await main();

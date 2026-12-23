#!/usr/bin/env bun
// `bun lint` on the tree that a commit would make: the base with only the selected paths of the snapshot laid over it.
// The whole tree is linted, not the changed files alone, because a changed type can break a file that did not change.
import { access, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jjCandidate, jjChanged, jjContext, jjExport } from "./jj-precommit.ts";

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
    [Symbol.asyncDispose]: () => rm(tree, { recursive: true, force: true }),
  };
  jjExport(context, tree, jjCandidate(context));
  const modules = join(context.root, "node_modules");
  const installed = await access(modules).then(
    () => true,
    () => false,
  );
  if (!installed) {
    process.stderr.write("lint-staged: run mise run setup first\n");
    return 2;
  }
  await symlink(modules, join(tree, "node_modules"));
  const child = Bun.spawn([process.execPath, "lint"], {
    cwd: tree,
    stdout: "inherit",
    stderr: "inherit",
    timeout: 120_000,
  });
  return await child.exited;
}

process.exitCode = await main();

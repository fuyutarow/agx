// The test files that have passed on this content, so that a second run after a failure takes only the rest. The key is the
// content, not the commit: a new message keeps the record, an edit loses it. A release does not read it; it asks for the
// Test workflow (tools/release/tested.ts).
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

// Made at run time.
const directory = `${REPO_ROOT}/.agent-state/passed`;
const Passed = jsonOf(z.object({ files: z.array(z.string()) }));

/** Hash of every path, type and content id of a revision; `@` takes in the working copy first. */
export function contentOf(revision: string): string {
  const listed = Bun.spawnSync(
    [
      "jj",
      "--no-pager",
      "--color=never",
      "file",
      "list",
      "-r",
      revision,
      "-T",
      'json(path) ++ "\\t" ++ file_type ++ "\\t" ++ normal_value ++ "\\n"',
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  if (listed.exitCode !== 0 || listed.stdout.length === 0) {
    process.stderr.write(
      `cannot read the tree of ${revision}: ${listed.stderr.toString().trim()}\n`,
    );
    process.exit(2);
  }
  return new Bun.CryptoHasher("sha256").update(listed.stdout).digest("hex");
}

const pathOf = (content: string): string => join(directory, `${content}.json`);

export async function passedOf(content: string): Promise<string[]> {
  const file = Bun.file(pathOf(content));
  return (await file.exists())
    ? (Passed.safeParse(await file.text()).data?.files ?? [])
    : [];
}

export const writePassed = async (
  content: string,
  files: string[],
): Promise<void> => {
  await Bun.write(pathOf(content), `${JSON.stringify({ files }, null, 2)}\n`);
};

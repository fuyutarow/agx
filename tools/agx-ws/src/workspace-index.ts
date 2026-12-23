import { refuse, type WorkspaceError } from "#src/errors.ts";
import { Result } from "better-result";
import { onPathAsync, PathMissing } from "@agx/shared/system.ts";
import { appendFile, mkdir } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { readJsonlLines } from "@agx/shared/jsonl.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { stateDir } from "#src/state-dir.ts";

const Entry = z.object({
  root: z.string().refine(isAbsolute),
  workspace: z.string().refine(isAbsolute),
});
const indexPath = () => join(stateDir(), "workspace-index.jsonl");

/** Append-only creation history; readers fail closed on damaged entries. */
export async function recordWorkspace(root: string, workspace: string) {
  return onPathAsync(indexPath(), async () => {
    await mkdir(stateDir(), { recursive: true });
    await appendFile(indexPath(), JSON.stringify({ root, workspace }) + "\n", {
      mode: 0o600,
    });
  });
}

export async function indexedWorkspaces(): Promise<
  Result<z.output<typeof Entry>[], WorkspaceError>
> {
  const entries: z.output<typeof Entry>[] = [];
  const read = await onPathAsync(indexPath(), async () => {
    const lines: string[] = [];
    for await (const line of readJsonlLines(indexPath())) lines.push(line);
    return lines;
  });
  if (read.isErr())
    return PathMissing.is(read.error) ? Result.ok([]) : Result.err(read.error);
  for (const line of read.value) {
    const parsed = jsonOf(Entry).safeParse(line);
    if (!parsed.success)
      return refuse(`${indexPath()}: ${parsed.error.message}`);
    entries.push(parsed.data);
  }
  return Result.ok(entries);
}

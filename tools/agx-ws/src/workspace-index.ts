import { onPathAsync } from "@agx/shared/system.ts";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "#src/state-dir.ts";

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

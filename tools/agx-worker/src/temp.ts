import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { onPath } from "@agx/shared/system.ts";
import { xdgStateHome } from "@agx/shared/state-dir.ts";

export function agxTempRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(xdgStateHome(env), "agx", "tmp");
}

/**
 * A run's temp directory: the run id's first 16 letters and digits under the temp root. Claude's
 * Linux sandbox puts its bridge sockets directly in TMPDIR; the former `runs/<id>/tmp` path was 78
 * bytes on an ordinary home and pushed them past the unix socket limit, so no sandboxed Bash
 * command could start (see claudeSandboxTempProblem).
 */
export function runTempDir(id: string, root = agxTempRoot()): string {
  return join(root, id.replaceAll(/[^0-9A-Za-z]/gu, "").slice(0, 16));
}

export type RunTemp = Readonly<{
  dir: string;
  env: Readonly<Record<"TMPDIR" | "TMP" | "TEMP", string>>;
}>;

/** The run cannot have a temp directory of its own; the message says why and nothing was started. */
export class RunTempRefused extends TaggedError("RunTempRefused")<{
  id: string;
  message: string;
}> {}

export function createRunTemp(
  id: string,
  root = agxTempRoot(),
): Result<RunTemp, RunTempRefused> {
  const refuse = (message: string) =>
    Result.err(new RunTempRefused({ id, message }));
  if (
    id === "" ||
    /[/\\]/u.test(id) ||
    id === "." ||
    id === ".." ||
    !/[0-9A-Za-z]/u.test(id)
  )
    return refuse(`agx: invalid run id for temp directory: ${id}`);
  const real = onPath(root, () => realpathSync(root)).unwrapOr(resolve(root));
  const systemTmp = onPath("/tmp", () => realpathSync("/tmp")).unwrapOr("/tmp");
  if (real === systemTmp)
    return refuse(
      `agx: refusing to start a worker with temp root ${systemTmp}`,
    );
  const dir = runTempDir(id, root);
  return onPath(dir, () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // Not recursive: a directory already there belongs to another run with the same prefix.
    mkdirSync(dir, { mode: 0o700 });
    return { dir, env: { TMPDIR: dir, TMP: dir, TEMP: dir } };
  }).mapError(
    (error) =>
      new RunTempRefused({
        id,
        message: `agx: cannot create run temp directory: ${error.message}`,
      }),
  );
}

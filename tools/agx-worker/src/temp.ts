import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { err, fromThrowable, Result } from "neverthrow";
import { xdgStateHome } from "../../shared/src/state-dir.ts";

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

export function createRunTemp(
  id: string,
  root = agxTempRoot(),
): Result<RunTemp, string> {
  if (
    id === "" ||
    /[/\\]/u.test(id) ||
    id === "." ||
    id === ".." ||
    !/[0-9A-Za-z]/u.test(id)
  )
    return err(`agx: invalid run id for temp directory: ${id}`);
  const real = fromThrowable(() => realpathSync(root))().unwrapOr(
    resolve(root),
  );
  const systemTmp = fromThrowable(() => realpathSync("/tmp"))().unwrapOr(
    "/tmp",
  );
  if (real === systemTmp)
    return err(`agx: refusing to start a worker with temp root ${systemTmp}`);
  return fromThrowable(
    () => {
      const dir = runTempDir(id, root);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      // Not recursive: a directory already there belongs to another run with the same prefix.
      mkdirSync(dir, { mode: 0o700 });
      return { dir, env: { TMPDIR: dir, TMP: dir, TEMP: dir } };
    },
    (error) => `agx: cannot create run temp directory: ${String(error)}`,
  )();
}

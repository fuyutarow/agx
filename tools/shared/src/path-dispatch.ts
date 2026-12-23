import { typeFlag } from "type-flag";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { constants as osConstants } from "node:os";

/** Compiled suite installs prefer executable siblings; Bun source runs use PATH. */
export async function resolveSuiteTool(
  target: string,
  execPath = process.execPath,
): Promise<string> {
  if (!/^agx(?:-[a-z][a-z0-9-]*)?(?:\.exe)?$/u.test(basename(execPath)))
    return target;
  const sibling = join(dirname(execPath), target);
  const executable = await stat(sibling).then(
    async (info) =>
      info.isFile() &&
      (await access(sibling, constants.X_OK).then(
        () => true,
        () => false,
      )),
    () => false,
  );
  return executable ? sibling : target;
}

/** Resolve agx beside any compiled suite executable; source runs use PATH. */
export async function resolveAgxBinary(
  execPath = process.execPath,
): Promise<string> {
  return resolveSuiteTool("agx", execPath);
}

// argv-forwarding: PATH
export async function forwardPath(
  target: string,
  argv: string[],
): Promise<number> {
  const parsed = typeFlag({}, [...argv], { ignore: () => true });
  if (Object.keys(parsed.unknownFlags).length > 0) {
    process.stderr.write(`${target}: unexpected forwarding flag\n`);
    return 2;
  }
  // bounded: the selected CLI owns its foreground command lifetime.
  // eslint-disable-next-line agx/spawn-needs-bound -- a person's foreground command runs as long as they let it.
  const child = Bun.spawn([target, ...argv], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const onTerm = () => {
    child.kill("SIGTERM");
  };
  const onInt = () => {
    child.kill("SIGINT");
  };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  const code = await child.exited.finally(() => {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  });
  const signal = child.signalCode;
  if (signal === null) return code;
  return (
    128 + (typeof signal === "number" ? signal : osConstants.signals[signal])
  );
}

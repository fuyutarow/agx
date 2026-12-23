import { Result, TaggedError } from "better-result";
import { onPathAsync, PathMissing } from "@agx/shared/system.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { stateDir } from "#src/state.ts";

export const Sandbox = z.enum(["none", "read-only", "workspace-write"]);
export const SandboxSource = z.enum([
  "flag",
  "ticket",
  "continued run",
  "agx.toml",
  "built-in default",
]);

/** The continued run's record does not say which sandbox it had. */
class SandboxRecordInvalid extends TaggedError("SandboxRecordInvalid")<{
  message: string;
}> {}

/** Old started events omitted sandbox; the native worker receipt retained it. */
export async function recordedSandbox(
  previous: { id: string; sandbox?: string | undefined } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Result<string | undefined, SandboxRecordInvalid>> {
  const invalid = (message: string) =>
    Result.err(new SandboxRecordInvalid({ message }));
  if (previous === undefined) return Result.ok(undefined);
  if (previous.sandbox !== undefined) {
    const parsed = Sandbox.safeParse(previous.sandbox);
    return parsed.success
      ? Result.ok(parsed.data)
      : invalid(parsed.error.message);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(previous.id))
    return invalid("invalid continued run id");
  const path = join(stateDir(env), "runs", previous.id, `${previous.id}.json`);
  const text = await onPathAsync(path, async () => readFile(path, "utf8"));
  if (text.isErr())
    return PathMissing.is(text.error)
      ? Result.ok(undefined)
      : invalid(text.error.message);
  const parsed = jsonOf(
    z.looseObject({ sandbox: Sandbox.optional() }),
  ).safeParse(text.value);
  if (!parsed.success)
    return invalid(`invalid sandbox receipt ${path}: ${parsed.error.message}`);
  return Result.ok(parsed.data.sandbox);
}

/**
 * The nearer statement wins: this run's flag, this ticket, the run being continued, then the
 * repository's agx.toml ([worker] sandbox, trunk revision), then workspace-write.
 */
export function resolveSandbox(
  flag: string | undefined,
  ticket: string | undefined,
  continued: string | undefined,
  repository: string | undefined,
) {
  if (flag !== undefined)
    return { sandbox: flag, sandbox_source: SandboxSource.enum.flag };
  if (ticket !== undefined)
    return { sandbox: ticket, sandbox_source: SandboxSource.enum.ticket };
  if (continued !== undefined)
    return {
      sandbox: continued,
      sandbox_source: SandboxSource.enum["continued run"],
    };
  if (repository !== undefined)
    return {
      sandbox: repository,
      sandbox_source: SandboxSource.enum["agx.toml"],
    };
  return {
    sandbox: "workspace-write",
    sandbox_source: SandboxSource.enum["built-in default"],
  };
}

// The one boundary to the operating system and to text formats that throw. Each refusal a caller can act on has its own
// tag, so no caller reads an errno or a message to tell a missing file from an unreadable one.
import { Result, TaggedError } from "better-result";
import { z } from "#src/zod.ts";

const Errno = z.object({ code: z.string() });

/** The errno name of a system error, such as ENOENT; undefined for any other value. */
const errnoOf = (cause: unknown): string | undefined =>
  Errno.safeParse(cause).data?.code;

/** The text of a caught value, for a message. */
export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Nothing is at the path: often the ordinary first-run state. */
export class PathMissing extends TaggedError("PathMissing")<{
  path: string;
  code: string;
  message: string;
  cause: unknown;
}> {}

/** The path could not be read or changed for another reason: permission, wrong kind, I/O. */
export class PathUnavailable extends TaggedError("PathUnavailable")<{
  path: string;
  code: string;
  message: string;
  cause: unknown;
}> {}

export type PathError = PathMissing | PathUnavailable;

const pathError =
  (path: string) =>
  (cause: unknown): PathError => {
    const code = errnoOf(cause) ?? "unknown error";
    const facts = { path, code, message: errorMessage(cause), cause };
    return code === "ENOENT"
      ? new PathMissing(facts)
      : new PathUnavailable(facts);
  };

/** Run a synchronous file operation; `path` is what the refusal names. */
export const onPath = <T>(
  path: string,
  operation: () => Awaited<T>,
): Result<T, PathError> =>
  Result.try({ try: operation, catch: pathError(path) });

/** Run an asynchronous file operation; `path` is what the refusal names. */
export const onPathAsync = async <T>(
  path: string,
  operation: () => Promise<T>,
): Promise<Result<T, PathError>> =>
  Result.tryPromise({ try: operation, catch: pathError(path) });

/** No process or process group has the id. */
export class ProcessGone extends TaggedError("ProcessGone")<{
  pid: number;
  message: string;
  cause: unknown;
}> {}

/** The process exists and this user may not signal it, or the signal is not valid. */
export class SignalRefused extends TaggedError("SignalRefused")<{
  pid: number;
  message: string;
  cause: unknown;
}> {}

/** Send a signal; 0 only asks whether the process can be signalled. A negative id names a process group. */
export const sendSignal = (
  pid: number,
  signal: NodeJS.Signals | 0,
): Result<true, ProcessGone | SignalRefused> =>
  Result.try({
    try: () => process.kill(pid, signal),
    catch: (cause) => {
      const facts = { pid, message: errorMessage(cause), cause };
      return errnoOf(cause) === "ESRCH"
        ? new ProcessGone(facts)
        : new SignalRefused(facts);
    },
  });

/** The executable is missing, not executable, or the system could not start it. */
export class CommandNotStarted extends TaggedError("CommandNotStarted")<{
  command: string;
  message: string;
  cause: unknown;
}> {}

/** Start a child process; the exit code is the caller's to read. */
export const startCommand = <T>(
  command: string,
  start: () => Awaited<T>,
): Result<T, CommandNotStarted> =>
  Result.try({
    try: start,
    catch: (cause) =>
      new CommandNotStarted({ command, message: errorMessage(cause), cause }),
  });

/** The text is not an instant such as 2026-12-23T00:00:00Z. */
export class InstantInvalid extends TaggedError("InstantInvalid")<{
  text: string;
  message: string;
  cause: unknown;
}> {}

export const parseInstant = (
  text: string,
): Result<Temporal.Instant, InstantInvalid> =>
  Result.try({
    try: () => Temporal.Instant.from(text),
    catch: (cause) =>
      new InstantInvalid({ text, message: errorMessage(cause), cause }),
  });

/** Seconds from one recorded instant to a later one. */
export const secondsBetween = (
  start: string,
  end: string,
): Result<number, InstantInvalid> =>
  Result.all([parseInstant(start), parseInstant(end)]).map(([from, to]) =>
    to.since(from).total({ unit: "seconds" }),
  );

/** The text is not TOML; the message names the line. */
export class TomlInvalid extends TaggedError("TomlInvalid")<{
  message: string;
  cause: unknown;
}> {}

export const parseToml = (text: string): Result<unknown, TomlInvalid> =>
  Result.try({
    try: (): unknown => Bun.TOML.parse(text),
    catch: (cause) => new TomlInvalid({ message: errorMessage(cause), cause }),
  });

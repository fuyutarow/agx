// The TypeSafe (Jev) API key, found in ONE place for every caller: dispatch's auto pick and, later,
// repo-retrieve's judge.
//
// Order: TYPESAFE_API_KEY in the environment (a caller under `fnox exec`), then `fnox get` (the
// machine's secret store: macOS Keychain on the Mac, an age file on WSL — ~/.config/fnox), then the
// legacy ~/.config/typesafe/.env. Each miss is named, so "no key" always says where it looked, and
// a fnox miss says which kind it was, because each kind has a different repair command.
// The key is returned to the caller only; it is never printed, logged or put in argv.
import { Result, TaggedError } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Why fnox gave no value. */
export type FnoxMiss =
  | { kind: "not-installed" }
  | { kind: "no-config" }
  | { kind: "no-secret" }
  | { kind: "failed"; detail: string };

/** A secret and which of the places held it. */
export type Secret = { key: string; source: "env" | "fnox" | "file" };

/** No place holds the secret; the message names every place, and `recover` is the command that stores it. */
export class SecretMissing extends TaggedError("SecretMissing")<{
  message: string;
  fnox: FnoxMiss;
  recover: string | undefined;
}> {}

const legacyFile = (): string =>
  join(process.env["HOME"] ?? homedir(), ".config/typesafe/.env");

const fnoxBin = (): string | null =>
  Bun.which("fnox", { PATH: process.env["PATH"] ?? "" });

function fnoxRun(args: string[]) {
  return Bun.spawnSync([fnoxBin() ?? "fnox", ...args], {
    cwd: process.env["HOME"] ?? homedir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
}

/** fnox's own error text as one bounded line. A failed lookup never holds the value. */
function fnoxError(stderr: string): string {
  const text = stderr
    .replaceAll(process.env["HOME"] ?? homedir(), "~")
    .replaceAll(/[│×]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  const message = /^Error:\s*(?:fnox::\S+(?:\s+\(\S+\))?\s+)?(.*)$/u.exec(
    text,
  )?.[1];
  return (message ?? text).slice(0, 200).trim();
}

/** fnox gave no value; `miss` says which repair applies. */
class FnoxMissed extends TaggedError("FnoxMissed")<{ miss: FnoxMiss }> {}

function fromFnox(name: string): Result<string, FnoxMissed> {
  const missed = (miss: FnoxMiss) => Result.err(new FnoxMissed({ miss }));
  const r = fnoxRun(["get", name]);
  if (r.exitCode !== 0) {
    const error = fnoxError(r.stderr.toString());
    if (error.startsWith("No configuration file found"))
      return missed({ kind: "no-config" });
    if (/^Secret \S+ not found/u.test(error))
      return missed({ kind: "no-secret" });
    const exit = `fnox exit ${r.exitCode ?? "killed"}`;
    return missed({
      kind: "failed",
      detail: error === "" ? exit : `${exit}: ${error}`,
    });
  }
  const key = r.stdout.toString().trim();
  return key === ""
    ? missed({ kind: "failed", detail: "fnox returned an empty value" })
    : Result.ok(key);
}

function fromLegacyFile(): string | undefined {
  if (!existsSync(legacyFile())) return undefined;
  const m = /^TYPESAFE_API_KEY=(\S+)$/mu.exec(
    readFileSync(legacyFile(), "utf8"),
  );
  return m?.[1];
}

function missText(name: string, miss: FnoxMiss): string {
  if (miss.kind === "not-installed") return "fnox not installed";
  if (miss.kind === "no-config") return "fnox has no config file";
  if (miss.kind === "no-secret") return `fnox config has no ${name}`;
  return miss.detail;
}

/**
 * The command that repairs a fnox miss for `name`, to run in a terminal. It never holds the value:
 * `fnox set` without a value argument prompts for it with hidden input.
 */
export function fnoxRecovery(name: string, miss: FnoxMiss): string {
  const set = `fnox set -g ${name}`;
  if (miss.kind === "not-installed")
    return `brew install fnox && fnox init -g && ${set}`;
  if (miss.kind === "no-config") return `fnox init -g && ${set}`;
  if (miss.kind === "failed") return "fnox doctor";
  const listed = fnoxRun(["provider", "list"]);
  const providers =
    listed.exitCode === 0
      ? listed.stdout
          .toString()
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /^[\w.-]+$/u.test(line))
      : [];
  if (providers.length === 1) return `${set} --provider ${providers[0]}`;
  return providers.length === 0
    ? `fnox provider add --global <name> <type> && ${set} --provider <name>`
    : `${set} --provider <${providers.join("|")}>`;
}

/** Resolve a named secret without exposing it in process arguments or diagnostics. */
export function resolveSecret(
  name: string,
  environment: NodeJS.ProcessEnv,
  file: () => string | undefined,
  fileDescription: string,
): Result<Secret, SecretMissing> {
  const env = environment[name];
  if (env !== undefined && env !== "")
    return Result.ok({ key: env, source: "env" });
  const fnox =
    fnoxBin() === null
      ? Result.err(new FnoxMissed({ miss: { kind: "not-installed" } }))
      : fromFnox(name);
  if (fnox.isOk()) return Result.ok({ key: fnox.value, source: "fnox" });
  const key = file();
  if (key !== undefined) return Result.ok({ key, source: "file" });
  return Result.err(
    new SecretMissing({
      message: `no ${name} (env unset; ${missText(name, fnox.error.miss)}; ${fileDescription})`,
      fnox: fnox.error.miss,
      recover: undefined,
    }),
  );
}

/**
 * The key and where it came from, or why none was found (every place tried is named) and the
 * command that stores it.
 */
export function typesafeKey(): Result<Secret, SecretMissing> {
  return resolveSecret(
    "TYPESAFE_API_KEY",
    process.env,
    fromLegacyFile,
    `${legacyFile()} absent or without the key`,
  ).mapError(
    ({ message, fnox }) =>
      new SecretMissing({
        message,
        fnox,
        recover: fnoxRecovery("TYPESAFE_API_KEY", fnox),
      }),
  );
}

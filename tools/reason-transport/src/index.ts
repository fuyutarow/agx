import { sendSignal, startCommand } from "@agx/shared/system.ts";
import { spawn } from "node:child_process";
import { jsonOf, z } from "@agx/shared/zod.ts";

export type Failure =
  | { kind: "refused"; text: string }
  | { kind: "unavailable"; text: string }
  | { kind: "usage"; text: string }
  | { kind: "unknown"; text: string };
export type Outcome<T> = { kind: "accepted"; value: T } | Failure;

// The send result is the only Reason Network prose agx interprets: render.rs:45,159-182.
export function parseProse(_kind: "send", text: string): string[] | undefined {
  const ids = [
    ...text.matchAll(/^message id ([0-9A-HJKMNP-TV-Z]{26})\r?$/gmu),
  ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
  return ids.length === 1 ? ids : undefined;
}

const textOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const validDeadline = (value: number) =>
  Number.isFinite(value) && value > 0 && value <= 2_147_483_647;

const directory = z.object({
  sessions: z.array(z.object({ address: z.string(), is_me: z.boolean() })),
});

/** Resolve a vendor session without registering it or opening an MCP connection. */
export async function lookupAddress(
  // The input of a caller is checked here, whatever its type said.
  options:
    | {
        binary: string | undefined;
        vendor: string | undefined;
        session: string | undefined;
        deadlineMs: number;
      }
    | undefined,
): Promise<Outcome<string>> {
  if (
    options?.binary === undefined ||
    options.binary.length === 0 ||
    options.vendor === undefined ||
    options.vendor.length === 0 ||
    options.session === undefined ||
    options.session.length === 0 ||
    !validDeadline(options.deadlineMs)
  )
    return {
      kind: "usage",
      text: "binary, vendor, session and a positive deadlineMs are required",
    };
  let agent: string | undefined;
  if (options.vendor === "claude") agent = "claude-code";
  if (options.vendor === "codex") agent = "codex";
  if (agent === undefined)
    return { kind: "usage", text: "vendor must be claude or codex" };
  // The narrowing of the check above does not reach into the callback.
  const { binary } = options;
  const started = startCommand(binary, () =>
    spawn(binary, ["who", "--json"], {
      env: {
        ...process.env,
        REASON_NETWORK_AGENT: agent,
        REASON_NETWORK_SESSION: options.session,
      },
      stdio: "pipe",
      detached: true,
    }),
  );
  if (started.isErr())
    return { kind: "unavailable", text: started.error.message };
  const child = started.value;
  const { pid } = child;
  child.stdin.end();
  child.stderr.resume();
  child.on("exit", () => {
    if (pid !== undefined) sendSignal(-pid, "SIGKILL");
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  return new Promise((resolve) => {
    let timedOut = false;
    let error: string | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) sendSignal(-pid, "SIGKILL");
      child.kill("SIGKILL");
    }, options.deadlineMs);
    child.on("error", (cause) => {
      error = textOf(cause);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ kind: "unknown", text: "who deadline expired" });
        return;
      }
      if (error !== undefined || code !== 0) {
        resolve({
          kind: "unavailable",
          text: error ?? `who exited with code ${code}`,
        });
        return;
      }
      const parsed = jsonOf(directory).safeParse(output);
      if (!parsed.success) {
        resolve({ kind: "unavailable", text: "invalid who JSON directory" });
        return;
      }
      const [match, ...others] = parsed.data.sessions.filter(
        (row) => row.is_me,
      );
      if (match === undefined) {
        resolve({
          kind: "refused",
          text: "session is not registered or not live",
        });
        return;
      }
      if (others.length > 0) {
        resolve({
          kind: "unknown",
          text: "multiple sessions identify as this session",
        });
        return;
      }
      resolve({ kind: "accepted", value: match.address });
    });
  });
}

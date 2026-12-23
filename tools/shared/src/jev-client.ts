// The one way agx reaches Jev (TypeSafe System One, or the reseller in front of it): the
// routing pick, the grade and `ask` all POST through here. One home for the key lookup, the time
// bound, the failure reasons and the trace that runs.jsonl keeps — before 2026-10-06 the same
// transport was written twice (here and a separate jev CLI, now retired) and the two drifted (key
// sources, reasons). What a caller asks and how it reads the answer stay with the caller.
import { Result, TaggedError } from "better-result";
import { typesafeKey } from "#src/typesafe-key.ts";
import { jsonOf, z } from "#src/zod.ts";

/** Resolve the shared endpoint override, refusing retired variable names. */
/** The configured Jev address is not one the key may be sent to. */
export class EndpointInvalid extends TaggedError("EndpointInvalid")<{
  message: string;
}> {}

export function jevEndpoint(
  defaultUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Result<string, EndpointInvalid> {
  const retired = ["AGX_NEXT_JEV_URL", "JEX_JEV_URL"].filter(
    (name) => env[name] !== undefined,
  );
  if (retired.length > 0)
    return Result.err(
      new EndpointInvalid({
        message: `${retired.join(", ")} is no longer supported; unset it and use JEV_URL instead`,
      }),
    );
  return Result.ok(env["JEV_URL"] ?? defaultUrl);
}

/** What runs.jsonl keeps about one Jev call (never the key). */
export interface JevTrace {
  endpoint: string;
  request: unknown;
  key_source?: string;
  status?: number;
  response?: unknown;
  error?: string;
  latency_ms: number;
}

/** The HTTP answer that arrived, whatever its status: the caller judges it. */
export type JevAnswer = {
  status: number;
  text: string;
  model?: string;
  trace: JevTrace;
};

/** No complete HTTP answer arrived; `recover` is the command that stores a missing key. */
export class JevUnreached extends TaggedError("JevUnreached")<{
  message: string;
  recover: string | undefined;
  trace: JevTrace;
}> {}

function errorDetail(error: unknown, depth = 0): string {
  if (depth > 3) return "";
  if (error instanceof Error)
    return [
      error.name,
      error.message,
      error.cause === undefined ? "" : errorDetail(error.cause, depth + 1),
    ]
      .filter((part) => part !== "")
      .join(" ");
  return String(error);
}

function transportFailure(error: unknown): string {
  const detail = errorDetail(error);
  const normalized = detail.toLowerCase();
  if (normalized.includes("timeout") || normalized.includes("timed out"))
    return "timeout";
  if (
    normalized.includes("enotfound") ||
    normalized.includes("eai_again") ||
    normalized.includes("getaddrinfo")
  )
    return "DNS lookup failed";
  if (
    normalized.includes("econnreset") ||
    normalized.includes("connection reset")
  )
    return "connection reset";
  if (normalized.includes("socket") && normalized.includes("closed"))
    return "connection closed";
  if (normalized.includes("abort")) return "timeout or aborted request";
  return error instanceof Error
    ? `network error (${error.name})`
    : "network error";
}

/** POST `request` to `url` with the TypeSafe key, bounded by `timeoutMs`. */
export async function postJev(
  url: string,
  request: unknown,
  timeoutMs: number,
): Promise<Result<JevAnswer, JevUnreached>> {
  const trace: JevTrace = { endpoint: url, request, latency_ms: 0 };
  const key = typesafeKey();
  const unreached = (message: string, recover?: string) =>
    Result.err(new JevUnreached({ message, recover, trace }));
  if (key.isErr())
    return unreached(
      `jev unavailable: ${key.error.message}`,
      key.error.recover,
    );
  trace.key_source = key.value.source;
  const started = performance.now();
  const res = await Result.tryPromise(async () =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.value.key}`,
        "content-type": "application/json",
        // Jev's gateway can close idle keep-alive sockets. Avoid reusing one so a stale
        // pooled connection cannot hide the HTTP status that the server sent.
        connection: "close",
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    }),
  );
  if (res.isErr()) {
    trace.latency_ms = Math.round(performance.now() - started);
    trace.error = transportFailure(res.error.cause);
    return unreached(`jev transport failed: ${trace.error}`);
  }
  trace.status = res.value.status;
  const body = await Result.tryPromise(async () => res.value.text());
  trace.latency_ms = Math.round(performance.now() - started);
  if (body.isErr()) {
    trace.error = transportFailure(body.error.cause);
    return unreached(
      `jev HTTP ${res.value.status}; response body failed: ${trace.error}`,
    );
  }
  const text = body.value.replaceAll(key.value.key, "[REDACTED]");
  const response = jsonOf(
    z.looseObject({ model: z.string().trim().min(1).optional() }),
  ).safeParse(text);
  return Result.ok({
    status: res.value.status,
    text,
    ...(response.success && response.data.model !== undefined
      ? { model: response.data.model }
      : {}),
    trace,
  });
}

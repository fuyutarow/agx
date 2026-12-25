import { leave } from "@agx/shared/leave.ts";
import { Result, TaggedError } from "better-result";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import cliPackage from "#package.json" with { type: "json" };
import { jsonOf, jsonText, z } from "@agx/shared/zod.ts";
import { interimReturnWriter } from "#src/report.ts";
import {
  claudeSandboxTempProblem,
  workerEnvironment,
} from "#src/workers/environment.ts";
import {
  claudeCredentialDetails,
  recordAttemptCredential,
  type CredentialSource,
} from "#src/workers/claude-credential.ts";
import { progressWriter } from "#src/workers/codex-progress.ts";
import { foldClaudeEvent, resultEvent } from "#src/workers/claude-progress.ts";
import { stateDir } from "#src/state.ts";
import {
  CAPACITY_EXIT,
  CAPACITY_STOP_GRACE_MS,
  capacityMessage,
  creditsUnavailable,
  modelAnswered,
  modelWaitMs,
} from "#src/workers/capacity.ts";

const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, cliPackage, cliArgv);

let emptyStringFlag: string | undefined;

function rejectPrototypeFlag(type: string, flag: string): void {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stdout.write(
      `${JSON.stringify({ exit_code: 2, error: `Unknown option '--${flag}'` })}\n`,
    );
    process.exit(2);
  }
}

function nonEmptyString(flag: string): (value: string) => string {
  return (value) => {
    if (value === "") emptyStringFlag = flag;
    return value;
  };
}

const permissionModes = new Set([
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "manual",
  "dontAsk",
  "plan",
]);

const relayTextLimit = 16_000;
const relayJsonLimit = 32_000;

export type RunConfig = Readonly<{
  target: string;
  prompt: string;
  model: string;
  permissionMode: string;
  // eslint-disable-next-line house/no-leading-limit-word -- the name of claude's own option, --max-turns.
  maxTurns: number;
  timeoutMs: number;
  // eslint-disable-next-line house/no-leading-limit-word -- the name of claude's own option, --max-budget-usd.
  maxBudgetUsd?: number | undefined;
  // claude --effort; undefined = the session default (settings effortLevel)
  effort?: string | undefined;
  safeMode: boolean;
  bare: boolean;
  allowedTools?: string | undefined;
  settings?: string | undefined;
  jsonSchema?: string | undefined;
  // When set, claude runs with stream-json and what it is doing is kept in this file (the
  // statusline Run rows read it; agx passes it); its `result` event is the answer.
  progressFile?: string | undefined;
  priceIn?: number | undefined;
  priceCachedIn?: number | undefined;
  priceOut?: number | undefined;
  route: "claude-api" | "claude-session";
  // Keep the session on disk (~/.claude/projects/<cwd>/<session>.jsonl) so `--resume` can continue
  // it. agx passes this for every worker it dispatches; probes and direct callers keep the
  // old no-persistence default.
  persistSession?: boolean | undefined;
  // claude --resume <session_id>: continue that session; the prompt is the next message. A session
  // that is resumed must be persisted, so this implies persistSession.
  resume?: string | undefined;
  claudeBin: string;
}>;

/** An option the wrapper cannot start with; the message names the option. */
class OptionInvalid extends TaggedError("OptionInvalid")<{
  message: string;
}> {}

export type RunResult = Readonly<{
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  claude: unknown;
  parseError: string | undefined;
  capacityCause?: string | undefined;
  creditsUnavailable?: boolean | undefined;
  credential?: "api_key" | "subscription" | undefined;
  credential_source?: CredentialSource | undefined;
}>;

type Relay = Readonly<{
  exit_code: number;
  timed_out: boolean;
  result?: string | undefined;
  session_id?: string | number | boolean | null | undefined;
  total_cost_usd?: string | number | boolean | null | undefined;
  usage?: unknown;
  structured_output?: unknown;
  /** Claude's result kind: `success`, or why it stopped (`error_max_turns`, ...). */
  subtype?: string | number | boolean | null | undefined;
  num_turns?: string | number | boolean | null | undefined;
  stdout?: string | undefined;
  stderr?: string | undefined;
  parse_error?: string | undefined;
  cause?: string;
  transient?: boolean;
  worker_fault?: boolean;
  credential?: "api_key" | "subscription" | undefined;
  credential_source?: CredentialSource | undefined;
  outcome?: "capacity";
}>;

const RecordSchema = z.record(z.string(), z.unknown());

/** The value as a plain string-keyed record, or undefined for any other JSON shape. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = RecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

type ParsedStdout = Readonly<{
  claude: unknown;
  parseError: string | undefined;
}>;

export async function runClaude(config: RunConfig): Promise<RunResult> {
  const environment = workerEnvironment(process.env);
  const marker = join(stateDir(), "claude-credits-unavailable");
  const details =
    config.route === "claude-api"
      ? claudeCredentialDetails(environment)
      : { credential: "subscription" as const, credential_source: undefined };
  if (config.route !== "claude-api") {
    delete environment["ANTHROPIC_API_KEY"];
    delete environment["ANTHROPIC_AUTH_TOKEN"];
  }
  if (config.route === "claude-api" && details.credential !== "api_key")
    return {
      exitCode: 75,
      timedOut: false,
      stdout: "",
      stderr: "claude-api key unavailable",
      claude: undefined,
      parseError: undefined,
      capacityCause: "credential_unavailable",
    };
  const first = await runClaudeAttempt(
    config,
    environment,
    details.credential,
    details.credential_source,
  );
  if (
    first.creditsUnavailable === true &&
    details.credential === "api_key" &&
    !first.timedOut
  ) {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "credits unavailable\n");
  }
  return first;
}

async function runClaudeAttempt(
  config: RunConfig,
  environment: NodeJS.ProcessEnv,
  credential: "api_key" | "subscription",
  credential_source?: CredentialSource,
): Promise<RunResult> {
  const session = config.resume ?? crypto.randomUUID();
  const args = [
    "-p",
    config.prompt,
    "--model",
    config.model,
    "--permission-mode",
    config.permissionMode,
    "--output-format",
    ...(config.progressFile === undefined
      ? ["json"]
      : ["stream-json", "--verbose"]),
    "--max-turns",
    String(config.maxTurns),
  ];

  if (config.resume !== undefined) args.push("--resume", config.resume);
  else {
    args.push("--session-id", session);
    if (config.persistSession !== true) args.push("--no-session-persistence");
  }

  if (config.safeMode) args.push("--safe-mode");
  if (config.bare) args.push("--bare");
  if (config.maxBudgetUsd !== undefined)
    args.push("--max-budget-usd", String(config.maxBudgetUsd));
  if (config.effort !== undefined) args.push("--effort", config.effort);
  if (config.allowedTools !== undefined)
    args.push("--allowed-tools", config.allowedTools);
  if (config.settings !== undefined) args.push("--settings", config.settings);
  if (config.jsonSchema !== undefined)
    args.push("--json-schema", config.jsonSchema);

  recordAttemptCredential({ credential, credential_source });
  const deadline = new AbortController();
  let capacityCause: string | undefined;
  let creditsFailed = false;
  let timedOut = false;
  let modelWaitTimer: ReturnType<typeof setTimeout> | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const expire = (): void => {
    timedOut = true;
    deadline.abort();
  };
  const boundTimer = setTimeout(expire, config.timeoutMs);
  process.on("SIGUSR1", expire);
  const cleanup = (): void => {
    clearTimeout(boundTimer);
    clearTimeout(modelWaitTimer);
    clearTimeout(forceKillTimer);
    process.removeListener("SIGUSR1", expire);
  };
  const signal = deadline.signal;
  using _deadlineLifecycle = { [Symbol.dispose]: cleanup };
  const child = Bun.spawn([config.claudeBin, ...args], {
    cwd: config.target,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: environment,
    signal: signal,
    killSignal: "SIGTERM",
  });
  const stopForCapacity = (cause: string): void => {
    if (capacityCause !== undefined) return;
    capacityCause = cause;
    deadline.abort();
    // bounded: a vendor retry loop gets at most one second to terminate.
    forceKillTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, CAPACITY_STOP_GRACE_MS);
  };
  const waitMs = modelWaitMs();
  modelWaitTimer = setTimeout(() => {
    stopForCapacity(
      `no model response from ${config.model} within ${waitMs} ms`,
    );
  }, waitMs);
  const observeCapacity = (line: string): void => {
    if (creditsUnavailable(line)) {
      creditsFailed = true;
      stopForCapacity("credits_unavailable");
      return;
    }
    const cause = capacityMessage(line, "claude");
    if (cause !== undefined) stopForCapacity(cause);
  };
  await using _childLifecycle = {
    [Symbol.asyncDispose]: async () => {
      deadline.abort();
      await child.exited;
    },
  };

  const progressPrices =
    config.priceIn === undefined || config.priceOut === undefined
      ? undefined
      : {
          input: config.priceIn,
          cachedInput: config.priceCachedIn ?? config.priceIn,
          output: config.priceOut,
        };
  const progress =
    config.progressFile === undefined
      ? undefined
      : progressWriter(config.progressFile, foldClaudeEvent, progressPrices);
  const secrets = [
    environment["ANTHROPIC_API_KEY"],
    environment["ANTHROPIC_AUTH_TOKEN"],
  ].flatMap((value) => (value === undefined || value === "" ? [] : [value]));
  const redact = (value: string): string =>
    secrets.reduce(
      (text, secret) => text.replaceAll(secret, "[REDACTED]"),
      value,
    );
  const AssistantText = z.looseObject({
    type: z.literal("assistant"),
    message: z.looseObject({
      content: z.array(
        z.looseObject({ type: z.string(), text: z.string().optional() }),
      ),
    }),
  });
  const recordInterim = interimReturnWriter(
    process.env["AGX_INTERIM_REPORTS_FILE"],
  );
  const feed = async (received: string): Promise<void> => {
    const line = redact(received);
    observeCapacity(line);
    if (modelAnswered(line, "claude")) clearTimeout(modelWaitTimer);
    progress?.feed(line);
    const event = jsonOf(AssistantText).safeParse(line);
    if (!event.success) return;
    // The writer keeps only a valid interim RETURN, as the Codex wrapper's does.
    await recordInterim(
      event.data.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("\n"),
    );
  };
  const graced = async (reading: Promise<string>): Promise<string> =>
    child.exited.then(async () =>
      Promise.race([reading, Bun.sleep(1_000).then(() => "")]),
    );
  const [stdout, stderr, exitCode] = await Promise.all([
    graced(
      readLines(child.stdout, feed, (line) => {
        observeCapacity(redact(line));
      }),
    ),
    graced(
      readLines(
        child.stderr,
        (line) => {
          observeCapacity(redact(line));
        },
        (line) => {
          observeCapacity(redact(line));
        },
      ),
    ),
    child.exited,
  ]);
  await recordInterim.flush();
  cleanup();
  let resultExit = exitCode;
  if (timedOut) resultExit = 124;
  if (capacityCause !== undefined) resultExit = CAPACITY_EXIT;
  progress?.flush();
  if (config.progressFile !== undefined) {
    const result = resultEvent(redact(stdout));
    return {
      exitCode: resultExit,
      timedOut,
      stdout: redact(stdout),
      stderr: redact(stderr),
      claude: result,
      parseError:
        result === undefined
          ? "no result event in the stream-json output"
          : undefined,
      capacityCause,
      creditsUnavailable: creditsFailed,
      credential,
      credential_source,
    };
  }

  // A JSON syntax error is a zod issue (never a throw); its message is "not valid JSON: <parser text>"; the prefix is dropped to keep the old parseError.
  const decoded = jsonText.safeParse(redact(stdout));
  const parsed: ParsedStdout = decoded.success
    ? { claude: decoded.data, parseError: undefined }
    : {
        claude: undefined,
        parseError: (decoded.error.issues[0]?.message ?? "").replace(
          /^not valid JSON: /u,
          "",
        ),
      };
  const claude = parsed.claude;
  const parseError = parsed.parseError;

  return {
    exitCode: resultExit,
    timedOut,
    stdout: redact(stdout),
    stderr: redact(stderr),
    claude,
    parseError,
    capacityCause,
    creditsUnavailable: creditsFailed,
    credential,
    credential_source,
  };
}

/** The whole stream as text, handing each complete line to `onLine` as it arrives. */
async function readLines(
  stream: ReadableStream<Uint8Array> | null,
  onLine: (line: string) => void | Promise<void>,
  onPartial: (line: string) => void,
): Promise<string> {
  if (stream === null) return "";
  const decoder = new TextDecoder();
  let text = "";
  let pending = "";
  for await (const chunk of stream) {
    const piece = decoder.decode(chunk, { stream: true });
    text += piece;
    const lines = (pending + piece).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) await onLine(line);
    onPartial(pending);
  }
  if (pending !== "") await onLine(pending);
  return text;
}

function boundedText(value: string): string {
  if (value.length <= relayTextLimit) return value;
  return `${value.slice(0, relayTextLimit)}\n[truncated: ${value.length} chars total]`;
}

function boundedJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  const encoded = JSON.stringify(value);
  if (encoded.length <= relayJsonLimit) return value;
  return { truncated: true, chars: encoded.length };
}

function primitive(
  value: unknown,
): string | number | boolean | null | undefined {
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
    ? value
    : undefined;
}

export function toRelay(run: RunResult): Relay {
  const claude = asRecord(run.claude);
  const capacity: Partial<Relay> =
    run.capacityCause === undefined
      ? {}
      : ({
          outcome: "capacity",
          cause: run.capacityCause,
          transient: true,
          worker_fault: false,
        } satisfies Partial<Relay>);
  if (claude === undefined) {
    return {
      ...capacity,
      credential: run.credential,
      credential_source: run.credential_source,
      exit_code: run.exitCode,
      timed_out: run.timedOut,
      stdout: boundedText(run.stdout),
      stderr: boundedText(run.stderr),
      parse_error: run.parseError,
    };
  }

  const result = claude["result"];
  return {
    ...capacity,
    credential: run.credential,
    credential_source: run.credential_source,
    exit_code: run.exitCode,
    timed_out: run.timedOut,
    result: typeof result === "string" ? boundedText(result) : undefined,
    session_id: primitive(claude["session_id"]),
    total_cost_usd: primitive(claude["total_cost_usd"]),
    usage: boundedJson(claude["usage"]),
    structured_output: boundedJson(claude["structured_output"]),
    subtype: primitive(claude["subtype"]),
    num_turns: primitive(claude["num_turns"]),
    stderr: boundedText(run.stderr),
  };
}

function requiredValue(
  value: string | undefined,
  option: string,
): Result<string, OptionInvalid> {
  if (value === "")
    return Result.err(
      new OptionInvalid({ message: `${option} requires a value` }),
    );
  if (value === undefined) {
    return Result.err(new OptionInvalid({ message: `${option} is required` }));
  }
  return Result.ok(value);
}

// Cleye's Number flag parser never throws on malformed input: it hands back a non-finite
// number (NaN/Infinity — surfaces as `null` through JSON.stringify, which is how this was
// first measured) instead of raising, unlike the old hand-rolled `Number(value)` + throw.
// Every Number flag is routed through this null-or-not-positive check before use (W11).
function positiveNumber(
  value: number | null | undefined,
  label: string,
): Result<number, OptionInvalid> {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  )
    return Result.err(
      new OptionInvalid({ message: `${label} must be a positive number` }),
    );
  return Result.ok(value);
}

function positiveInteger(
  value: number | null | undefined,
  label: string,
): Result<number, OptionInvalid> {
  const parsed = positiveNumber(value, label);
  if (parsed.isErr()) return parsed;
  if (!Number.isInteger(parsed.value))
    return Result.err(
      new OptionInvalid({ message: `${label} must be an integer` }),
    );
  return parsed;
}

function directory(path: string): Result<string, OptionInvalid> {
  if (!existsSync(path) || !statSync(path).isDirectory())
    return Result.err(
      new OptionInvalid({ message: `target is not a directory: ${path}` }),
    );
  return Result.ok(path);
}

function parsePrice(
  raw: string | undefined,
  name: string,
): Result<number | undefined, OptionInvalid> {
  if (raw === undefined) return Result.ok(undefined);
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? Result.ok(value)
    : Result.err(
        new OptionInvalid({ message: `${name} must be a non-negative number` }),
      );
}

async function configFromCli(): Promise<Result<RunConfig, OptionInvalid>> {
  // Schema keys are camelCase; Cleye accepts the kebab-case spelling on the command
  // line (e.g. `promptFile` here is set by `--prompt-file`) — the CLI spelling is unchanged.
  const parsed = cli(
    {
      name: "run-claude.ts",
      parameters: [],
      flags: {
        target: nonEmptyString("--target"),
        promptFile: nonEmptyString("--prompt-file"),
        model: nonEmptyString("--model"),
        permissionMode: nonEmptyString("--permission-mode"),
        effort: nonEmptyString("--effort"),
        maxTurns: String,
        timeoutMs: String,
        maxBudgetUsd: String,
        allowedTools: nonEmptyString("--allowed-tools"),
        settings: nonEmptyString("--settings"),
        jsonSchemaFile: nonEmptyString("--json-schema-file"),
        claudeBin: nonEmptyString("--claude-bin"),
        progressFile: nonEmptyString("--progress-file"),
        priceIn: String,
        priceCachedIn: String,
        priceOut: String,
        route: String,
        resume: nonEmptyString("--resume"),
        persistSession: Boolean,
        safeMode: Boolean,
        bare: Boolean,
      },
      strictFlags: true,
      ignoreArgv: rejectPrototypeFlag,
    },
    undefined,
    cliArgv(),
  );

  if (emptyStringFlag !== undefined)
    return Result.err(
      new OptionInvalid({ message: `${emptyStringFlag} requires a value` }),
    );

  if (parsed._.length > 0) {
    return Result.err(
      new OptionInvalid({
        message: `Unexpected argument '${parsed._[0]}'. This command does not take positional arguments`,
      }),
    );
  }

  const values = parsed.flags;
  const priceIn = parsePrice(values.priceIn, "--price-in");
  const priceCachedIn = parsePrice(values.priceCachedIn, "--price-cached-in");
  const priceOut = parsePrice(values.priceOut, "--price-out");
  if (priceIn.isErr()) return Result.err(priceIn.error);
  if (priceCachedIn.isErr()) return Result.err(priceCachedIn.error);
  if (priceOut.isErr()) return Result.err(priceOut.error);
  const targetValue = requiredValue(values.target, "--target");
  if (targetValue.isErr()) return Result.err(targetValue.error);
  const target = directory(targetValue.value);
  if (target.isErr()) return Result.err(target.error);
  const promptFileValue = requiredValue(values.promptFile, "--prompt-file");
  if (promptFileValue.isErr()) return Result.err(promptFileValue.error);
  const promptFile = promptFileValue.value;
  if (!existsSync(promptFile))
    return Result.err(
      new OptionInvalid({
        message: `prompt file does not exist: ${promptFile}`,
      }),
    );
  const modelValue = requiredValue(values.model, "--model");
  if (modelValue.isErr()) return Result.err(modelValue.error);
  const model = modelValue.value;
  const permissionMode = values.permissionMode ?? "plan";
  if (!permissionModes.has(permissionMode))
    return Result.err(
      new OptionInvalid({
        message: `unsupported permission mode: ${permissionMode}`,
      }),
    );
  const turnsResult = positiveInteger(
    Number(values.maxTurns ?? "12"),
    "--max-turns",
  );
  if (turnsResult.isErr()) return Result.err(turnsResult.error);
  const timeoutResult = positiveInteger(
    Number(values.timeoutMs ?? "300000"),
    "--timeout-ms",
  );
  if (timeoutResult.isErr()) return Result.err(timeoutResult.error);
  const budgetResult =
    values.maxBudgetUsd === undefined
      ? undefined
      : positiveNumber(Number(values.maxBudgetUsd), "--max-budget-usd");
  if (budgetResult !== undefined && budgetResult.isErr())
    return Result.err(budgetResult.error);
  const route = values.route;
  if (route !== "claude-api" && route !== "claude-session")
    return Result.err(new OptionInvalid({ message: "invalid Claude route" }));
  const jsonSchemaFile = values.jsonSchemaFile;
  const jsonSchema =
    jsonSchemaFile === undefined
      ? undefined
      : await Bun.file(jsonSchemaFile).text();
  const claudeBin = values.claudeBin ?? "claude";
  if (Bun.which(claudeBin) === null)
    return Result.err(
      new OptionInvalid({
        message: `claude binary is not runnable: ${claudeBin}`,
      }),
    );
  // Refuse before spawning rather than let every sandboxed Bash call fail inside the session.
  const sandboxed =
    values.settings !== undefined &&
    jsonOf(
      z.looseObject({ sandbox: z.looseObject({ enabled: z.literal(true) }) }),
    ).safeParse(values.settings).success;
  const tempProblem =
    sandboxed && process.platform === "linux"
      ? claudeSandboxTempProblem(tmpdir())
      : undefined;
  if (tempProblem !== undefined)
    return Result.err(new OptionInvalid({ message: tempProblem }));
  const bare = values.bare ?? false;
  const safeMode = values.safeMode ?? false;
  if (bare && safeMode)
    return Result.err(
      new OptionInvalid({
        message: "--bare and --safe-mode are mutually exclusive",
      }),
    );

  const prompt = await Bun.file(promptFile).text();
  return Result.ok({
    target: target.value,
    prompt,
    model,
    permissionMode,
    maxTurns: turnsResult.value,
    timeoutMs: timeoutResult.value,
    ...(budgetResult !== undefined ? { maxBudgetUsd: budgetResult.value } : {}),
    safeMode,
    bare,
    allowedTools: values.allowedTools,
    ...(values.settings === undefined ? {} : { settings: values.settings }),
    ...(values.effort === undefined ? {} : { effort: values.effort }),
    jsonSchema,
    ...(values.progressFile === undefined
      ? {}
      : { progressFile: values.progressFile }),
    ...(priceIn.value === undefined ? {} : { priceIn: priceIn.value }),
    ...(priceCachedIn.value === undefined
      ? {}
      : { priceCachedIn: priceCachedIn.value }),
    ...(priceOut.value === undefined ? {} : { priceOut: priceOut.value }),
    route,
    ...(values.resume === undefined ? {} : { resume: values.resume }),
    persistSession: values.persistSession ?? false,
    claudeBin,
  });
}

async function main(): Promise<void> {
  const configResult = await configFromCli();
  if (configResult.isErr()) {
    process.stdout.write(
      `${JSON.stringify({ exit_code: 2, error: configResult.error.message })}\n`,
    );
    return leave(2);
  }
  const config = configResult.value;
  const run = await runClaude(config);
  const relay = toRelay(run);
  process.stdout.write(`${JSON.stringify(relay)}\n`);
  let exitCode = run.exitCode;
  if (exitCode === 0 && asRecord(run.claude) !== undefined) exitCode = 0;
  else if (exitCode === 0) exitCode = 1;
  await leave(exitCode);
}

export async function runMain(): Promise<void> {
  await Promise.try(main).then(undefined, async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(
      `${JSON.stringify({ exit_code: 2, error: message })}\n`,
    );
    await leave(2);
  });
}

if (import.meta.main) await runMain();

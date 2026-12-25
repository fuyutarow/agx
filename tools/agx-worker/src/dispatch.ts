import { Result, TaggedError } from "better-result";
import { physicalPath } from "@agx/shared/physical-path.ts";
import {
  errorMessage,
  onPathAsync,
  parseToml,
  type PathError,
  type TomlInvalid,
} from "@agx/shared/system.ts";
import { recordRefusal, printPreflightFailures } from "#src/next/preflight.ts";
import { composePreflightRefusal } from "#src/next/sandbox-needs.ts";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
} from "node:fs/promises";
import { rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { cli as cleyeCli } from "cleye";
import { standardCli } from "@agx/shared/cli.ts";
import cliPackage from "#package.json" with { type: "json" };
import { jsonOf, z } from "@agx/shared/zod.ts";
import { validateSlug, type SlugInvalid } from "@agx/shared/slug.ts";
import {
  DispatchBindingSchema,
  type DispatchBinding,
} from "@agx/shared/agx-dispatch-binding.ts";
import { JJ_READ_ARGS, readPastWriters } from "@agx/shared/jj-read.ts";
import { readonlyCommand } from "@agx/shared/readonly-command.ts";
import {
  inspectionTimeout,
  InspectionUnavailable,
  registeredRepoForTicket,
  resolveAgxConfig,
} from "@agx/shared/agx-config.ts";
import { resolveSuiteTool } from "@agx/shared/path-dispatch.ts";
import { stateDir as resolveStateDir } from "@agx/shared/state-dir.ts";

import { stableCommand, stableSelfCommand } from "#src/self-command.ts";
import { parseNextTicket } from "#src/next/ticket.ts";
import { recordedSandbox, resolveSandbox, Sandbox } from "#src/next/sandbox.ts";
import { append, now } from "#src/next/store.ts";
import { leaseFor } from "#src/next/lease.ts";
import { resolveRunId } from "#src/next/run-id.ts";
import { timeBoxUnchangedRefusal } from "#src/next/continue.ts";
import { timeboxLineageRefusal } from "#src/next/timebox-lineage.ts";
import { stateDir } from "#src/state.ts";
import { resolveTicketReference } from "#src/next/ticket-home.ts";
import { ADD_TIMEOUT_MS, addTimeoutMs } from "@agx/agx-ws/deadline.ts";

// The one bound on every inspection command dispatch runs (check, ls, repository reads); the
// environment variable of the same name overrides it. A command that owns a longer deadline of
// its own passes that deadline instead, as agx ws add does below.
export const DISPATCH_COMMAND_TIMEOUT_MS = 60_000;
// agx ws add owns its whole-command deadline (WS_ADD_TIMEOUT_MS, default 900 s) and on expiry names
// the step it stopped in. Dispatch waits that long plus this grace, so ws add, not a SIGKILL from
// the 60 s inspection bound, ends a slow checkout and reports where it was.
export const DISPATCH_WS_ADD_GRACE_MS = 30_000;
const DispatchCommandTimeoutMs = z.coerce
  .number()
  .int()
  .positive()
  .max(2_147_483_647);

/** DISPATCH_COMMAND_TIMEOUT_MS is not a number of milliseconds a timer accepts. */
class CommandTimeoutInvalid extends TaggedError("CommandTimeoutInvalid")<{
  message: string;
}> {}

/** The recorded path is not a workspace of the repository. */
class WorkspaceUnregistered extends TaggedError("WorkspaceUnregistered")<{
  message: string;
}> {}

const unregistered = (message: string) =>
  Result.err(new WorkspaceUnregistered({ message }));

type InvokeResult =
  | { kind: "command"; code: number; out: string; err: string }
  | {
      kind: "timeout-error";
      code: 127;
      out: "";
      err: string;
    };

function dispatchCommandTimeoutMs(
  env: NodeJS.ProcessEnv,
): Result<number, CommandTimeoutInvalid> {
  const configured = env["DISPATCH_COMMAND_TIMEOUT_MS"];
  if (configured === undefined) return Result.ok(DISPATCH_COMMAND_TIMEOUT_MS);
  const parsed = DispatchCommandTimeoutMs.safeParse(configured);
  if (!parsed.success)
    return Result.err(
      new CommandTimeoutInvalid({
        message:
          "DISPATCH_COMMAND_TIMEOUT_MS must be a positive integer of at most 2147483647 milliseconds",
      }),
    );
  return Result.ok(parsed.data);
}

function reportDispatchTimeoutError(message: string): number {
  process.stderr.write(`agx worker dispatch: ${message}\n`);
  return 1;
}

const cliArgv = () => process.argv.slice(2);
const cli = standardCli(cleyeCli, cliPackage, cliArgv);

const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("agx worker dispatch: unknown option '--__proto__'\n");
    process.exit(2);
  }
};

const RunRow = z.looseObject({
  id: z.string().min(1),
  ticket: z.string(),
  state: z.enum(["running", "ended"]),
  continues: z.string().nullable().optional(),
  outcome: z.string().nullable().optional(),
  cwd: z.string(),
  workspace: z.string().optional(),
  unit: z.string().optional(),
  sandbox: Sandbox.optional(),
  sandbox_source: z.string().optional(),
  sandbox_effective: z.string().optional(),
  sandbox_effective_source: z.string().optional(),
  row: z.string().optional(),
  route: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
});
const Rows = jsonOf(z.array(RunRow));
const WorkspaceResult = jsonOf(z.object({ workspace: z.string().min(1) }));
type RunRow = z.output<typeof RunRow>;

export async function invoke(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
  bound = "DISPATCH_COMMAND_TIMEOUT_MS",
): Promise<InvokeResult> {
  const timeoutResult =
    timeoutMs === undefined
      ? dispatchCommandTimeoutMs(env)
      : Result.ok(timeoutMs);
  if (timeoutResult.isErr())
    return {
      kind: "timeout-error",
      code: 127,
      out: "",
      err: timeoutResult.error.message,
    };
  const effectiveTimeoutMs = timeoutResult.value;
  const started = performance.now();
  const child = Bun.spawn(args, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: effectiveTimeoutMs,
    killSignal: "SIGKILL",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (
    child.signalCode === "SIGKILL" &&
    performance.now() - started >= effectiveTimeoutMs
  )
    return {
      kind: "command",
      code: 75,
      out: "",
      err: inspectionTimeout(bound, effectiveTimeoutMs, args, cwd).message,
    };
  if (code === 75)
    return {
      kind: "command",
      code,
      out,
      err:
        err.trim() === ""
          ? `inspection unavailable; command=${JSON.stringify(args)}; cwd=${cwd}; exit=75; no stderr`
          : err.trim().replaceAll(/[\r\n]+/gu, "; "),
    };
  return { kind: "command", code, out, err };
}

export async function invokeReadonly(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; out: string; err: string }> {
  const bound = dispatchCommandTimeoutMs(env);
  if (bound.isErr()) return { code: 127, out: "", err: bound.error.message };
  const timeoutMs = bound.value;
  const command = readonlyCommand(args, cwd, env);
  const once = async () => {
    const started = performance.now();
    const child = Bun.spawn(command.cmd, {
      cwd,
      env: command.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (
      child.signalCode === "SIGKILL" &&
      performance.now() - started >= timeoutMs
    )
      return {
        code: 75,
        out: "",
        err: inspectionTimeout(
          "DISPATCH_COMMAND_TIMEOUT_MS",
          timeoutMs,
          args,
          cwd,
        ).message,
      };
    if (code === 75)
      return {
        code,
        out,
        err:
          err.trim() === ""
            ? `inspection unavailable; command=${JSON.stringify(args)}; cwd=${cwd}; exit=75; no stderr`
            : err.trim().replaceAll(/[\r\n]+/gu, "; "),
      };
    return { code, out, err };
  };
  return readPastWriters(once, ({ err }) => err);
}

async function repositoryRootFromCommand(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  fallback: string,
): Promise<{ root?: string; error?: string; code?: number }> {
  const found = await invokeReadonly(args, cwd, env);
  const root = found.out.trim();
  if (found.code === 0 && root !== "") return { root: resolve(root) };
  const reason = found.err.trim();
  return {
    error: reason !== "" ? reason : fallback,
    code: found.code === 75 ? 75 : 1,
  };
}

async function defaultRepositoryRoot(
  path: string,
  env: NodeJS.ProcessEnv,
): Promise<{ root?: string; error?: string; code?: number }> {
  const resolvedPath = await onPathAsync(path, async () => realpath(path));
  if (resolvedPath.isErr()) return { error: resolvedPath.error.message };
  const physical = resolvedPath.value;
  const info = await lstat(physical).catch(() => null);
  let probe = info?.isDirectory() === true ? physical : dirname(physical);
  while (true) {
    const jj = await lstat(join(probe, ".jj")).catch(() => null);
    if (jj !== null)
      return repositoryRootFromCommand(
        ["jj", ...JJ_READ_ARGS, "workspace", "root", "--name", "default"],
        probe,
        env,
        `cannot resolve jj default workspace from ${path}`,
      );
    const git = await lstat(join(probe, ".git")).catch(() => null);
    if (git !== null)
      return repositoryRootFromCommand(
        ["git", "--no-optional-locks", "rev-parse", "--show-toplevel"],
        probe,
        env,
        `cannot resolve Git root from ${path}`,
      );
    const parent = dirname(probe);
    if (parent === probe)
      return {
        error: `cannot resolve repository default workspace from ${path}`,
      };
    probe = parent;
  }
}

const ticketsValue = (value: string | undefined) =>
  value === undefined ? "unset" : JSON.stringify(value);

/**
 * A ticket in a registered repository's tickets directory belongs to that repository
 * (`root` of its repos/<name>.toml); otherwise the repository is found by walking up from
 * the ticket's directory. Two registrations claiming the ticket refuse.
 */
async function ticketRepositoryRoot(
  ticketPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ root?: string; error?: string; code?: number }> {
  const lookup = await registeredRepoForTicket(ticketPath);
  if (lookup.isErr()) return { error: lookup.error.message };
  if (lookup.value.kind === "registered")
    return defaultRepositoryRoot(lookup.value.root, env);
  const walked = await defaultRepositoryRoot(dirname(ticketPath), env);
  if (walked.root !== undefined) return walked;
  const examined =
    lookup.value.examined.length === 0
      ? "no registered repos/*.toml files"
      : lookup.value.examined
          .map(
            (entry) =>
              `${entry.path} (tickets = ${ticketsValue(entry.tickets)})`,
          )
          .join(", ");
  return {
    ...walked,
    error: `${walked.error ?? "cannot resolve repository"}; ticket ${ticketPath} is not inside a .jj or .git tree and no registered repository has tickets = <directory containing it>; examined: ${examined}`,
  };
}

async function listedRuns(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ rows?: RunRow[]; error?: string; code?: number }> {
  const result = await invoke(
    [...stableSelfCommand(), "ls", "--json", "--all"],
    cwd,
    env,
  );
  if (result.code !== 0)
    return {
      code: result.code === 75 ? 75 : 1,
      error:
        result.err.trim() !== ""
          ? result.err.trim()
          : `agx worker ls exited ${result.code}`,
    };
  const parsed = Rows.safeParse(result.out);
  return parsed.success
    ? { rows: parsed.data }
    : { error: "agx worker ls returned an invalid run list" };
}

async function reserveContinuation(
  previous: RunRow,
  unit: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const lockRoot = join(resolveStateDir(env), "continuations");
  await mkdir(lockRoot, { recursive: true });
  const path = join(
    lockRoot,
    `${createHash("sha256").update(previous.id).digest("hex")}.json`,
  );
  const writeLock = async () => {
    const file = await open(path, "wx").catch(() => null);
    if (file === null) return false;
    await file.writeFile(
      JSON.stringify({ pid: process.pid, unit, previous_id: previous.id }),
    );
    await file.close();
    return true;
  };
  if (await writeLock()) {
    process.once("exit", () => {
      rmSync(path, { force: true });
    });
    return path;
  }
  const ownerText = await readFile(path, "utf8").catch(() => "");
  const owner = jsonOf(
    z.looseObject({
      pid: z.number(),
      unit: z.string(),
      previous_id: z.string(),
    }),
  ).safeParse(ownerText);
  const ownerAlive = owner.success
    ? await Promise.try(() => process.kill(owner.data.pid, 0)).then(
        () => true,
        () => false,
      )
    : true;
  if (ownerAlive) {
    const detail = owner.success
      ? `${owner.data.unit}.service, dispatcher pid ${owner.data.pid}`
      : "owner state unavailable";
    process.stderr.write(
      `agx worker dispatch: cannot continue ${previous.id}: continuation of that run is already starting or running (${detail})\n`,
    );
    return undefined;
  }
  await unlink(path).catch(() => null);
  if (!(await writeLock())) {
    process.stderr.write(
      `agx worker dispatch: cannot continue ${previous.id}: another continuation is starting\n`,
    );
    return undefined;
  }
  process.once("exit", () => {
    rmSync(path, { force: true });
  });
  return path;
}

async function waitForUnitEnd(
  runId: string,
  unit: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  waitMs: number,
): Promise<number> {
  const deadline = Temporal.Now.instant().epochMilliseconds + waitMs;
  while (true) {
    const status = await invoke(
      ["systemctl", "--user", "is-active", "--quiet", `${unit}.service`],
      cwd,
      env,
    );
    if (status.kind === "timeout-error")
      return reportDispatchTimeoutError(status.err);
    if (status.code === 75) {
      process.stderr.write(`${status.err}\n`);
      return 75;
    }
    if (status.code !== 0) return 0;
    const remaining = Math.max(
      0,
      deadline - Temporal.Now.instant().epochMilliseconds,
    );
    if (remaining === 0) {
      process.stderr.write(
        `agx worker dispatch: timed out waiting for run ${runId}, unit ${unit}.service; remaining state=running (waited ${waitMs}ms)\n`,
      );
      return 75;
    }
    process.stderr.write(
      `agx worker dispatch: waiting for run ${runId}, unit ${unit}.service to end (remaining ${Math.ceil(remaining / 1000)}s)\n`,
    );
    await Bun.sleep(Math.min(250, remaining));
  }
}

/** The file does not begin like a ticket. */
class TicketHeaderMissing extends TaggedError("TicketHeaderMissing")<{
  message: string;
}> {
  constructor() {
    super({ message: "ticket starts with +++ front matter" });
  }
}

async function ticketSlug(
  path: string,
): Promise<
  Result<string, PathError | SlugInvalid | TomlInvalid | TicketHeaderMissing>
> {
  const source = await onPathAsync(path, async () => readFile(path, "utf8"));
  if (source.isErr()) return Result.err(source.error);
  const front = /^\+\+\+\r?\n([\s\S]*?)\r?\n\+\+\+/u.exec(source.value);
  if (front === null) return Result.err(new TicketHeaderMissing());
  const frontMatter = front[1];
  if (frontMatter === undefined) return Result.err(new TicketHeaderMissing());
  const parsedToml = parseToml(frontMatter);
  if (parsedToml.isErr()) return Result.err(parsedToml.error);
  const metadata: unknown = parsedToml.value;
  const parsed = z
    .object({ name: z.string().min(1).optional() })
    .safeParse(metadata);
  const name = parsed.success
    ? (parsed.data.name ?? basename(path, ".md"))
    : basename(path, ".md");
  return validateSlug(name, "agx ticket new");
}

// Read the repository's registry, not directory names or a copied .jj marker.
async function registeredWorkspace(
  workspace: string,
  repo: string,
  env: NodeJS.ProcessEnv,
): Promise<Result<void, InspectionUnavailable | WorkspaceUnregistered>> {
  const physical = await onPathAsync(workspace, async () =>
    realpath(workspace),
  );
  if (physical.isErr()) return unregistered(physical.error.message);
  const jj = await lstat(join(repo, ".jj")).catch(() => null);
  const listed = await invokeReadonly(
    jj === null
      ? ["git", "--no-optional-locks", "worktree", "list", "--porcelain"]
      : [
          "jj",
          ...JJ_READ_ARGS,
          "workspace",
          "list",
          "-T",
          'json(self.root()) ++ "\\n"',
        ],
    repo,
    env,
  );
  if (listed.code !== 0) {
    const message =
      listed.err.trim() === ""
        ? "cannot read workspace registry"
        : listed.err.trim();
    return listed.code === 75
      ? Result.err(new InspectionUnavailable({ message }))
      : unregistered(message);
  }
  for (const line of listed.out.trim().split("\n")) {
    if (line === "" || (jj === null && !line.startsWith("worktree "))) continue;
    // Registry paths are lexical data: do not canonicalize unrelated workspaces.
    const decoded =
      jj === null
        ? { success: true as const, data: line.slice("worktree ".length) }
        : jsonOf(z.string().nullable()).safeParse(line);
    if (!decoded.success)
      return unregistered("invalid workspace registry path");
    const recorded = decoded.data;
    if (recorded === null) continue;
    if (recorded === "") continue;
    const path = resolve(repo, recorded);
    if (path !== resolve(workspace) && path !== physical.value) continue;
    if ((await realpath(path).catch(() => null)) === physical.value)
      return Result.ok();
  }
  return unregistered(`not a registered workspace of ${repo}`);
}

export async function dispatch(options: {
  ticketPath: string;
  json?: boolean;
  ws?: string;
  unit?: string;
  sandbox?: string;
  continuation?: string;
  session?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const callerEnv = options.env ?? process.env;
  if (callerEnv["PATH"] === undefined || callerEnv["PATH"] === "") {
    process.stderr.write(
      "agx worker dispatch: dispatcher PATH is missing; set PATH before dispatch\n",
    );
    return 2;
  }
  const workerCommand = stableSelfCommand();
  const env: NodeJS.ProcessEnv = { ...callerEnv };
  const reference = await resolveTicketReference(options.ticketPath, cwd);
  if (reference.contextError !== undefined) {
    process.stderr.write(`agx worker dispatch: ${reference.contextError}\n`);
    return reference.contextExitCode ?? 2;
  }
  const ticketPath = resolve(cwd, reference.path);
  const intakeBytes = await readFile(ticketPath).catch(() => null);
  if (intakeBytes === null && reference.searchedPaths.length > 0) {
    process.stderr.write(
      `agx worker dispatch: no such ticket: ${reference.input}; searched: ${reference.searchedPaths.map((path) => JSON.stringify(path)).join(", ")}\n`,
    );
    return 1;
  }
  const unchanged = await timeBoxUnchangedRefusal(
    options.continuation,
    intakeBytes,
    env,
  );
  if (unchanged !== undefined) return printPreflightFailures([unchanged]);
  const intakeTicket =
    intakeBytes === null
      ? undefined
      : parseNextTicket(intakeBytes.toString("utf8"), true);
  if (
    (intakeTicket?.intake?.length ?? 0) > 0 ||
    intakeTicket?.success === false
  ) {
    const failures = [
      ...(intakeTicket?.intake ?? []),
      ...(intakeTicket?.success === false
        ? (intakeTicket.reasons ?? [intakeTicket.reason]).map(
            (reason) =>
              `remand schema: "ticket" ${reason}. Fix: correct the ticket front matter`,
          )
        : []),
    ];
    recordRefusal(ticketPath, cwd, intakeBytes, failures, env);
    return printPreflightFailures(failures);
  }
  const ticket = await ticketSlug(ticketPath);
  if (ticket.isErr()) {
    process.stderr.write(`agx worker dispatch: ${ticket.error.message}\n`);
    return 1;
  }
  const slug = ticket.value;
  const parsedTicket = parseNextTicket(
    await readFile(ticketPath, "utf8"),
    true,
  );
  if (!parsedTicket.success) {
    process.stderr.write(
      `agx worker dispatch: invalid ticket: ${parsedTicket.reason}\n`,
    );
    return 2;
  }
  const dispatcherSession =
    [
      options.session,
      env["AGX_DISPATCHER_SESSION"],
      env["CLAUDE_CODE_SESSION_ID"],
      env["CODEX_SESSION_ID"],
    ].find((session) => session !== undefined && session !== "") ?? null;
  const wsSlug = options.ws ?? slug;
  const ticketRepo = await ticketRepositoryRoot(ticketPath, env);
  if (ticketRepo.root === undefined) {
    process.stderr.write(
      `agx worker dispatch: cannot resolve ticket repository: ${ticketRepo.error}\n`,
    );
    return ticketRepo.code ?? 1;
  }

  let unitInput = options.unit ?? `agt_${slug}`;
  let unit = unitInput.endsWith(".service")
    ? unitInput.slice(0, -".service".length)
    : unitInput;
  if (!/^[A-Za-z0-9][A-Za-z0-9:_.@-]*$/u.test(unit)) {
    process.stderr.write(
      `agx worker dispatch: invalid systemd unit name '${unitInput}'\n`,
    );
    return 2;
  }
  if (
    options.sandbox !== undefined &&
    !["none", "read-only", "workspace-write"].includes(options.sandbox)
  ) {
    process.stderr.write(
      "agx worker dispatch: --sandbox must be none, read-only, or workspace-write\n",
    );
    return 2;
  }
  const whichOptions = env["PATH"] === undefined ? {} : { PATH: env["PATH"] };
  if (
    Bun.which("systemctl", whichOptions) === null ||
    Bun.which("systemd-run", whichOptions) === null
  ) {
    process.stderr.write(
      "agx worker dispatch: systemctl and systemd-run are required\n",
    );
    return 1;
  }
  const failures: string[] = [];
  if (options.continuation === undefined) {
    const active = await invoke(
      ["systemctl", "--user", "is-active", "--quiet", `${unit}.service`],
      cwd,
      env,
    );
    if (active.kind === "timeout-error")
      return reportDispatchTimeoutError(active.err);
    if (active.code === 75) {
      process.stderr.write(`${active.err}\n`);
      return 75;
    }
    if (active.code === 0)
      failures.push(
        `agx worker dispatch: unit ${unit}.service is already running; repair: wait for it to end or choose --unit`,
      );
  }
  let workspace: string;
  let previous: RunRow | undefined;
  if (options.continuation !== undefined) {
    const runs = await listedRuns(cwd, env);
    if (runs.rows === undefined) {
      process.stderr.write(
        `agx worker dispatch: cannot read run records: ${runs.error}\n`,
      );
      return runs.code ?? 1;
    }
    const selected = resolveRunId(runs.rows, options.continuation);
    if (selected.kind === "error") {
      process.stderr.write(`agx worker dispatch: ${selected.error}\n`);
      return 2;
    }
    previous = selected.row;
    const lineageRefusal = await timeboxLineageRefusal(
      runs.rows,
      previous.id,
      parsedTicket.ticket,
      parsedTicket.prose,
      stateDir(env),
    );
    if (lineageRefusal !== undefined) {
      process.stderr.write(`agx worker dispatch: ${lineageRefusal}\n`);
      return 2;
    }
    const previousId = previous.id;
    const ongoingContinuation = runs.rows.find(
      (row) => row.continues === previousId && row.state === "running",
    );
    if (ongoingContinuation !== undefined) {
      process.stderr.write(
        `agx worker dispatch: cannot continue ${previous.id}: continuation ${ongoingContinuation.id} is already running in ${ongoingContinuation.unit ?? "unknown unit"}.service\n`,
      );
      return 2;
    }
    if (options.unit === undefined && previous.unit !== undefined) {
      unitInput = previous.unit;
      unit = unitInput.endsWith(".service")
        ? unitInput.slice(0, -".service".length)
        : unitInput;
    }
    const lock = await reserveContinuation(previous, unit, env);
    if (lock === undefined) return 2;
    const recorded =
      previous.workspace === ""
        ? previous.cwd
        : (previous.workspace ?? previous.cwd);
    const refuse = (reason: string): number => {
      process.stderr.write(
        `agx worker dispatch: cannot continue ${options.continuation}: recorded workspace ${JSON.stringify(recorded)}: ${reason.replaceAll(/[\r\n]+/gu, "; ")}; repair: restore/register that path with agx ws add or start a fresh run\n`,
      );
      return 2;
    };
    if (recorded === "" || !isAbsolute(recorded))
      return refuse("missing absolute workspace path in run record");
    workspace = await physicalPath(recorded);
    if (options.ws !== undefined && basename(workspace) !== `ws_${options.ws}`)
      return refuse(
        `--ws ${options.ws} names a different workspace; omit --ws to continue`,
      );
    const info = await onPathAsync(workspace, async () => lstat(workspace));
    if (info.isErr()) return refuse(info.error.message);
    const usable = await onPathAsync(workspace, async () =>
      realpath(workspace),
    );
    if (usable.isErr()) return refuse(usable.error.message);
    const directory = await onPathAsync(usable.value, async () =>
      lstat(usable.value),
    );
    if (directory.isErr()) return refuse(directory.error.message);
    if (!directory.value.isDirectory())
      return refuse("path is not a directory");
    const registered = await registeredWorkspace(
      workspace,
      ticketRepo.root,
      env,
    );
    if (registered.isErr() && InspectionUnavailable.is(registered.error)) {
      process.stderr.write(`${registered.error.message}\n`);
      return 75;
    }
    if (registered.isErr()) return refuse(registered.error.message);
  } else {
    const ws = await invoke(
      [
        await resolveSuiteTool("agx-ws"),
        "add",
        wsSlug,
        "--repo",
        ticketRepo.root,
        "--reuse",
        "--json",
      ],
      cwd,
      env,
      (addTimeoutMs(env) ?? ADD_TIMEOUT_MS) + DISPATCH_WS_ADD_GRACE_MS,
      "WS_ADD_TIMEOUT_MS (plus dispatch grace)",
    );
    if (ws.kind === "timeout-error") return reportDispatchTimeoutError(ws.err);
    if (ws.code !== 0) {
      const reason = ws.err.trim();
      process.stderr.write(
        `agx worker dispatch: agx ws add failed: ${reason !== "" ? reason : `exit ${ws.code}`}\n`,
      );
      return ws.code === 0 ? 1 : ws.code;
    }
    const parsedWorkspace = WorkspaceResult.safeParse(ws.out);
    if (
      !parsedWorkspace.success ||
      !isAbsolute(parsedWorkspace.data.workspace) ||
      basename(parsedWorkspace.data.workspace) !== `ws_${wsSlug}`
    ) {
      process.stderr.write(
        "agx worker dispatch: agx ws add returned an invalid workspace path\n",
      );
      return 1;
    }
    workspace = await physicalPath(parsedWorkspace.data.workspace);
  }

  if (previous?.state === "running") {
    const waitSetting = Number(env["AGX_DISPATCH_CONTINUE_WAIT_MS"] ?? 120_000);
    const waitMs =
      Number.isFinite(waitSetting) && waitSetting >= 0 ? waitSetting : 120_000;
    const waitUnit = previous.unit ?? unit;
    const waited = await waitForUnitEnd(
      previous.id,
      waitUnit,
      cwd,
      env,
      waitMs,
    );
    if (waited !== 0) return waited;
  }
  const continuationUnitStatus =
    previous === undefined
      ? undefined
      : await invoke(
          ["systemctl", "--user", "is-active", "--quiet", `${unit}.service`],
          cwd,
          env,
        );
  if (continuationUnitStatus?.kind === "timeout-error")
    return reportDispatchTimeoutError(continuationUnitStatus.err);
  if (continuationUnitStatus?.code === 75) {
    process.stderr.write(`${continuationUnitStatus.err}\n`);
    return 75;
  }
  if (continuationUnitStatus?.code === 0) {
    const ongoing = (await listedRuns(cwd, env)).rows?.find(
      (row) =>
        row.continues === (previous?.id ?? "") && row.state === "running",
    );
    if (ongoing !== undefined) {
      process.stderr.write(
        `agx worker dispatch: cannot continue ${previous?.id ?? "unknown run"}: continuation ${ongoing.id} is already running in ${unit}.service\n`,
      );
      return 2;
    }
    failures.push(
      `agx worker dispatch: unit ${unit}.service is already running; repair: wait for it to end or choose --unit`,
    );
  }

  const jjWorkspace = await lstat(join(workspace, ".jj")).catch(() => null);
  const revision = await invokeReadonly(
    jjWorkspace === null
      ? ["git", "--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"]
      : [
          "jj",
          ...JJ_READ_ARGS,
          "log",
          "-r",
          "@",
          "--no-graph",
          "-T",
          "commit_id",
        ],
    workspace,
    env,
  );
  const revisionId = revision.out.trim();
  if (revision.code === 75) {
    process.stderr.write(`${revision.err}\n`);
    return 75;
  }
  let revisionDescription = revisionId;
  if (
    revision.code !== 0 ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revisionId)
  ) {
    const reason =
      revision.err.trim() === "" ? "no revision output" : revision.err.trim();
    revisionDescription = `unavailable (revision exit=${revision.code}: ${reason.replaceAll(/[\r\n]+/gu, "; ")})`;
  }
  const tree = `--cd ${workspace} @/base_rev=${revisionDescription}`;

  const workspaceRepo = await defaultRepositoryRoot(workspace, env);
  if (workspaceRepo.root === undefined) {
    process.stderr.write(
      `agx worker dispatch: cannot verify ticket/workspace repositories: ${workspaceRepo.error}\n`,
    );
    return workspaceRepo.code ?? 1;
  }
  if (ticketRepo.root !== workspaceRepo.root) {
    failures.push(
      `agx worker dispatch: ticket repository ${ticketRepo.root} differs from workspace repository ${workspaceRepo.root}; repair: select a workspace in the ticket repository`,
    );
  }

  const recordedMode =
    options.sandbox === undefined && parsedTicket.ticket.sandbox === undefined
      ? await recordedSandbox(previous, env)
      : Result.ok(undefined);
  if (recordedMode.isErr()) {
    process.stderr.write(
      `agx worker dispatch: ${recordedMode.error.message}; repair: specify --sandbox or repair the continued run receipt\n`,
    );
    return 2;
  }
  // The repository's default is read only when nothing nearer names a sandbox.
  const repositoryConfig =
    options.sandbox === undefined &&
    parsedTicket.ticket.sandbox === undefined &&
    recordedMode.value === undefined
      ? await resolveAgxConfig(ticketRepo.root)
      : undefined;
  if (repositoryConfig?.isErr() === true) {
    process.stderr.write(
      `agx worker dispatch: ${repositoryConfig.error.message}; repair: correct agx.toml or specify --sandbox\n`,
    );
    return InspectionUnavailable.is(repositoryConfig.error) ? 75 : 2;
  }
  const resolvedSandbox = resolveSandbox(
    options.sandbox,
    parsedTicket.ticket.sandbox,
    recordedMode.value,
    repositoryConfig?.map((config) => config.workerSandbox).unwrapOr(undefined),
  );
  const parsedSandbox = Sandbox.safeParse(resolvedSandbox.sandbox);
  if (!parsedSandbox.success) {
    process.stderr.write(
      "agx worker dispatch: resolved sandbox mode is unsupported\n",
    );
    return 1;
  }
  const sandbox = parsedSandbox.data;
  const { sandbox_source } = resolvedSandbox;
  const checked = await invoke(
    [
      ...workerCommand,
      "check",
      ticketPath,
      "--cd",
      workspace,
      "--sandbox",
      sandbox,
      "--skip-routing",
      ...(previous === undefined ? [] : ["--continue", previous.id]),
    ],
    cwd,
    env,
  );
  if (checked.code === 75) {
    process.stderr.write(`${checked.err}\n`);
    return 75;
  }
  const refusal = composePreflightRefusal({
    tree,
    checkCode: checked.code,
    checkErr: checked.err,
    failures,
  });
  if (refusal !== undefined) {
    process.stderr.write(refusal);
    return 2;
  }

  if (checked.err !== "")
    process.stderr.write(
      checked.err.endsWith("\n") ? checked.err : `${checked.err}\n`,
    );

  const parsedBinding = DispatchBindingSchema.safeParse({
    id: randomUUID(),
    ticket: slug,
    workspace,
    unit,
  });
  if (!parsedBinding.success) {
    process.stderr.write("agx worker dispatch: cannot create run binding\n");
    return 1;
  }
  const binding: DispatchBinding = parsedBinding.data;
  const recordsCheck = await listedRuns(cwd, env);
  if (recordsCheck.rows === undefined) {
    process.stderr.write(
      `agx worker dispatch: cannot read run records: ${recordsCheck.error}\n`,
    );
    return recordsCheck.code ?? 1;
  }
  const recordBytes = intakeBytes ?? (await readFile(ticketPath));
  const lease = await leaseFor(process.pid, `${unit}.service`);
  // No publication here. The run's own `started` record publishes the snapshot, whereas a
  // publication scheduled by this process is awaited by next/cli.ts after the receipt (a full log
  // replay under a lock other dispatches may hold for up to 30 s), which kept every dispatch alive
  // for minutes. The launch-failed `ended` record below does publish: no run exists to do it.
  append(
    {
      kind: "dispatching",
      id: binding.id,
      at: now(),
      ticket: slug,
      writes: parsedTicket.ticket.writes,
      cwd: workspace,
      workspace,
      worker_name: unit,
      unit,
      workspace_name: basename(workspace),
      sandbox,
      sandbox_source,
      dispatcher_session: dispatcherSession,
      vendor_session: null,
      continues: previous?.id ?? null,
      supersedes: null,
      ticket_path: ticketPath,
      ticket_sha256: createHash("sha256").update(recordBytes).digest("hex"),
      pid: process.pid,
      lease,
    },
    stateDir(),
    false,
  );
  const receipt: {
    id: string;
    workspace: string;
    row: string | null;
    route: string | null;
    model: string | null;
    effort: string | null;
    sandbox: string;
    sandbox_source: string;
    sandbox_effective: null;
    sandbox_effective_source: null;
  } = {
    id: binding.id,
    workspace,
    row: null,
    route: null,
    model: null,
    effort: null,
    sandbox,
    sandbox_source,
    sandbox_effective: null,
    sandbox_effective_source: null,
  };
  const unitCommand = stableCommand(workerCommand);
  const args = [
    "systemd-run",
    "--user",
    `--unit=${unit}`,
    "--collect",
    "-p",
    "KillMode=mixed",
    "-p",
    "OOMPolicy=continue",
    "-p",
    "TimeoutStopSec=60",
    "-E",
    "CLAUDE_CODE_SESSION_ID",
    "-E",
    "CODEX_SESSION_ID",
    "-E",
    "CODEX_THREAD_ID",
    `--setenv=PATH=${callerEnv["PATH"]}`,
    "--setenv=AGX_WORKER_PATH_SOURCE=dispatcher",
    "--",
    ...unitCommand,
    "run",
    ticketPath,
    "--cd",
    workspace,
    "--dispatch-binding",
    JSON.stringify(binding),
    "--sandbox",
    sandbox,
    "--sandbox-source",
    sandbox_source,
    ...(options.session === undefined ? [] : ["--session", options.session]),
    ...(previous === undefined ? [] : ["--continue", previous.id]),
  ];
  const launch = await Result.tryPromise(async () => invoke(args, cwd, env));
  const started = launch.isOk()
    ? launch.value
    : { code: 127, out: "", err: errorMessage(launch.error.cause) };
  if (started.code !== 0) {
    append({
      kind: "ended",
      id: binding.id,
      at: now(),
      exit: started.code,
      outcome: "launch-failed",
      launch_stderr: started.err,
      report_path: null,
      vendor_session: null,
      verify: [],
    });
    const reason = started.err.trim();
    process.stderr.write(
      `agx worker dispatch: ${unit}.service did not start: ${reason !== "" ? reason : `systemd-run exited ${started.code}`}\n`,
    );
    return started.code;
  }
  process.stdout.write(
    options.json === true
      ? JSON.stringify(receipt) + "\n"
      : `${binding.id} workspace=${JSON.stringify(workspace)} row=pending route=pending model=pending effort=pending sandbox=${sandbox} sandbox_source=${JSON.stringify(sandbox_source)} sandbox_effective=unknown sandbox_effective_source=null; read the picked row with agx worker ls\n`,
  );
  return 0;
}

export async function dispatchMain(commandArgs: string[]): Promise<void> {
  const parsed = cli(
    {
      name: "agx-worker dispatch",
      parameters: ["<ticket>"],
      flags: {
        json: { type: Boolean, description: "print dispatch receipt as JSON" },
        ws: {
          type: String,
          description: "workspace slug (created as ws_<slug>)",
        },
        unit: { type: String, description: "systemd service unit name" },
        sandbox: {
          type: String,
          description: "none | read-only | workspace-write",
        },
        continue: {
          type: String,
          description:
            "previous run to continue; waits up to 120 seconds for its unit to end",
        },
        session: {
          type: String,
          description: "dispatching Claude Code or Codex session id",
        },
      },
      strictFlags: true,
      ignoreArgv: rejectPrototypeFlag,
    },
    undefined,
    commandArgs,
  );
  if (parsed._.length > 1) {
    process.stderr.write("agx-worker dispatch: unexpected argument\n");
    process.exitCode = 2;
    return;
  }
  const result = await Result.tryPromise(async () =>
    dispatch({
      ticketPath: parsed._.ticket,
      json: parsed.flags.json ?? false,
      ...(parsed.flags.ws === undefined ? {} : { ws: parsed.flags.ws }),
      ...(parsed.flags.unit === undefined ? {} : { unit: parsed.flags.unit }),
      ...(parsed.flags.sandbox === undefined
        ? {}
        : { sandbox: parsed.flags.sandbox }),
      ...(parsed.flags["continue"] === undefined
        ? {}
        : { continuation: parsed.flags["continue"] }),
      ...(parsed.flags.session === undefined
        ? {}
        : { session: parsed.flags.session }),
    }),
  );
  if (result.isOk()) process.exitCode = result.value;
  else {
    process.stderr.write(
      `agx worker dispatch: ${errorMessage(result.error.cause)}\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await dispatchMain(cliArgv());

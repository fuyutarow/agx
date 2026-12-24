import { Result } from "better-result";
import { physicalPath } from "@agx/shared/physical-path.ts";
import {
  CommandNotStarted,
  errorMessage,
  onPathAsync,
  secondsBetween,
  sendSignal,
} from "@agx/shared/system.ts";
import { fatalMessages } from "#src/next/exit.ts";
import { createHash, randomUUID } from "node:crypto";
import { inspectSandboxNeeds } from "#src/next/sandbox-needs.ts";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { validateSlug } from "@agx/shared/slug.ts";
import { ownerlessRefLocks } from "@agx/shared/ref-locks.ts";
import { checkPremises } from "#src/premises.ts";
import {
  exhaustionPolicy,
  loadRoster,
  routeFilterLabel,
} from "#src/roster/index.ts";
import { parseNextTicket, writeGlob } from "#src/next/ticket.ts";
import {
  ticketContext,
  ticketPlacement,
  treeRead,
  type TicketReferenceResolution,
} from "#src/next/ticket-home.ts";
import { JJ_READ_ARGS } from "@agx/shared/jj-read.ts";
import {
  append,
  now,
  stateDir,
  foldedRuns,
  runningWorkspaceRun,
} from "#src/next/store.ts";
import { verificationEnvironment } from "#src/next/verify.ts";
import {
  pinContinuation,
  timeBoxUnchangedRefusal,
} from "#src/next/continue.ts";
import { timeboxLineageRefusal } from "#src/next/timebox-lineage.ts";
import { readRouteUsage } from "#src/next/usage.ts";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { DispatchBindingSchema } from "@agx/shared/agx-dispatch-binding.ts";
import {
  recordedSandbox,
  resolveSandbox,
  Sandbox,
  SandboxSource,
} from "#src/next/sandbox.ts";
import {
  inspectionTimeout,
  ConfigInvalid,
  InspectionUnavailable,
  resolveAgxConfig,
  type ConfigFailure,
} from "@agx/shared/agx-config.ts";

export const PREFLIGHT_PREMISE_BUDGET_MS = 60_000;

/**
 * Writes parents that exist in `cwd` but hold no tracked file at `trunk`. agx worker dispatch
 * starts a fresh workspace from trunk, where such a directory does not exist, so the ticket that
 * passes here is refused there. An unreadable trunk yields no warning: this predicts, it does not judge.
 */
async function parentsAbsentAtTrunk(
  writes: readonly string[],
  cwd: string,
  trunk: string,
): Promise<string[]> {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [index, glob] of writes.entries()) {
    const parent = dirname(glob.split(/[*?[\]{}()!]/u, 1)[0] ?? "");
    if (
      !writeGlob.safeParse(glob).success ||
      parent === "." ||
      seen.has(parent)
    )
      continue;
    seen.add(parent);
    const here = await stat(resolve(cwd, parent)).catch(() => null);
    if (here?.isDirectory() !== true) continue;
    const tracked = await treeRead(
      ["jj", ...JJ_READ_ARGS, "file", "list", "-r", trunk, "--", parent],
      cwd,
    );
    if (tracked.exit === 0 && tracked.out.trim() === "")
      warnings.push(
        `ticket writes.${index}: ${glob} parent directory ${parent} exists in ${cwd} but has no tracked file at ${trunk}; agx worker dispatch starts its workspace from ${trunk} and will refuse this ticket. Land a file under ${parent}, or write the glob from a directory tracked at ${trunk}`,
      );
  }
  return warnings;
}

export type PreflightFlags = Readonly<
  Record<string, string | boolean | undefined>
>;
const value = (flags: PreflightFlags, key: string) =>
  typeof flags[key] === "string" ? flags[key] : undefined;

const LegacyReport = z.looseObject({
  summary: z.string().optional(),
  changes: z.array(z.unknown()).optional(),
});

async function repositoryCheck(
  command: string,
  path: string,
  cwd: string,
  timeoutMs: number,
  budgetMs: number,
): Promise<string | null> {
  const run = await Result.tryPromise({
    try: async () => {
      let timedOut = false;
      // eslint-disable-next-line agx/spawn-needs-bound -- the timer below kills the whole process group, which timeout does not.
      const child = Bun.spawn(["sh", "-c", command], {
        cwd,
        env: { ...process.env, AGX_TICKET_PATH: resolve(path) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
      const timer = setTimeout(() => {
        timedOut = true;
        const killed = sendSignal(-child.pid, "SIGKILL");
        if (killed.isErr()) child.kill("SIGKILL");
      }, timeoutMs);
      const [exit, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).finally(() => {
        clearTimeout(timer);
      });
      if (!timedOut && exit === 0) return null;
      return `repository check ${JSON.stringify(command)} ${timedOut ? `timed out after ${budgetMs}ms total command budget` : `exited ${exit}`}; output: ${out}${err}`;
    },
    catch: (cause) =>
      new CommandNotStarted({ command, message: errorMessage(cause), cause }),
  });
  return run.isOk()
    ? run.value
    : `repository check ${JSON.stringify(command)} could not run: ${run.error.message}`;
}

async function repositoryChecks(
  commands: string[],
  path: string,
  cwd: string,
  budgetMs: number,
): Promise<string[]> {
  const deadline = performance.now() + budgetMs;
  const failures: string[] = [];
  for (const command of commands) {
    const remaining = Math.floor(deadline - performance.now());
    const failure =
      remaining <= 0
        ? `repository check ${JSON.stringify(command)} timed out after ${budgetMs}ms total command budget`
        : await repositoryCheck(command, path, cwd, remaining, budgetMs);
    if (failure !== null) failures.push(failure);
  }
  return failures;
}

/**
 * The repair for a writes prefix whose parent is missing: one new directory under the deepest
 * existing one. "Write from the deepest existing directory" read as the root `**` when only the
 * root existed, widening the scope.
 */
async function anchoredWrite(
  cwd: string,
  prefix: string,
): Promise<{ anchored: string; missing: string }> {
  const parts = prefix.split("/").filter((part) => part !== "");
  let existing = 0;
  while (existing < parts.length - 1) {
    const entry = await stat(
      resolve(cwd, ...parts.slice(0, existing + 1)),
    ).catch(() => null);
    if (entry?.isDirectory() !== true) break;
    existing += 1;
  }
  const missing = parts.slice(0, existing + 1).join("/");
  return { anchored: `${missing}/**`, missing };
}

export async function earlyQuitRows(
  ticket: string,
  cwd: string,
): Promise<string[]> {
  return (
    await Promise.all(
      (await foldedRuns())
        .filter(
          (priorRun) =>
            priorRun.ticket === ticket &&
            priorRun.cwd === cwd &&
            // Read-only work changes no files when it succeeds; see failed_early_quit.
            priorRun.writes.length > 0,
        )
        .map(async (priorRun) => {
          if (priorRun.failed_early_quit) return [priorRun.row];
          const endedAt = priorRun.ended_at;
          const reportPath = priorRun.report_path;
          if (
            priorRun.state !== "ended" ||
            priorRun.exit !== 0 ||
            priorRun.returned !== undefined ||
            priorRun.changed_files !== undefined ||
            endedAt === null ||
            reportPath === null
          )
            return [];
          const duration = secondsBetween(priorRun.started_at, endedAt);
          if (!duration.isOk() || duration.value >= 120) return [];
          const text = await onPathAsync(reportPath, async () =>
            readFile(reportPath, "utf8"),
          );
          if (!text.isOk()) return [];
          const report = jsonOf(LegacyReport).safeParse(text.value);
          if (!report.success) return [];
          const returned = report.data.summary?.includes("agx-return") ?? false;
          return !returned && report.data.changes?.length === 0
            ? [priorRun.row]
            : [];
        }),
    )
  ).flat();
}

/** Inspect only: no routing, workspace reservation, run artifacts or worker launch. */
export async function preflight(
  path: string,
  cwd: string,
  flags: PreflightFlags = {},
  reference?: TicketReferenceResolution,
) {
  const failures: (string | ConfigFailure)[] = [];
  const add = (reason: string, repair: string) => {
    failures.push(`${reason.replaceAll(/[\r\n]+/gu, "; ")}; repair: ${repair}`);
  };
  const bytes = await readFile(path).catch(() => null);
  const effectFreeRefusal = await timeBoxUnchangedRefusal(
    value(flags, "continue"),
    bytes,
  );
  if (effectFreeRefusal !== undefined) failures.push(effectFreeRefusal);
  const parsed =
    bytes === null ? undefined : parseNextTicket(bytes.toString("utf8"), true);
  const ticket = parsed?.success === true ? parsed.ticket : undefined;
  failures.push(...(parsed?.intake ?? []));
  if (
    ticket !== undefined &&
    (parsed?.intake?.length ?? 0) === 0 &&
    ticket.writes.length === 0 &&
    ticket.verify.length === 0
  )
    add(
      "read-only ticket has no verify command",
      'declare a verify command that checks the output, for example test -s "$AGX_RUN_DIR/result.md"',
    );
  if (bytes === null) {
    const searched =
      reference === undefined || reference.searchedPaths.length === 0
        ? ""
        : `; searched: ${reference.searchedPaths.map((item) => JSON.stringify(item)).join(", ")}`;
    add(
      `no such ticket: ${reference?.input ?? path}${searched}`,
      "supply a readable ticket path",
    );
  }
  for (const reason of parsed?.success === false
    ? (parsed.reasons ?? [parsed.reason])
    : [])
    add(
      `remand schema: "ticket" invalid ticket: ${reason}. Fix: correct the ticket front matter`,
      "correct the ticket front matter",
    );
  for (const entry of ticket?.external_reads ?? [])
    if (isAbsolute(entry) && !existsSync(entry))
      add(
        `external_reads path does not exist: ${JSON.stringify(entry)}`,
        "restore the path or correct external_reads",
      );
  const continuationId = value(flags, "continue");
  const lineageRefusal =
    parsed?.success === true &&
    (parsed.intake?.length ?? 0) === 0 &&
    continuationId !== undefined
      ? await timeboxLineageRefusal(
          await foldedRuns(),
          continuationId,
          parsed.ticket,
          parsed.prose,
          stateDir(),
        )
      : undefined;
  if (lineageRefusal !== undefined) failures.push(lineageRefusal);
  // Intake and lineage refusals precede host inspection and all launch effects.
  if (
    effectFreeRefusal !== undefined ||
    (parsed?.intake?.length ?? 0) > 0 ||
    lineageRefusal !== undefined
  )
    return {
      effectFreeRefusal: effectFreeRefusal !== undefined,
      lineageRefusal,
      temporary: undefined,
      failures,
      ticket,
      bytes,
      prose: parsed?.success === true ? parsed.prose : "",
      ctx: undefined,
      premise_commits: [],
      sandbox: Sandbox.enum["workspace-write"],
      sandbox_source: SandboxSource.enum["built-in default"],
      binding: undefined,
      pinned: undefined,
      loaded: undefined,
    };
  if (parsed?.success === true && parsed.warnings.length > 0)
    process.stderr.write(
      `WARN ignored legacy ticket fields: ${parsed.warnings.join(", ")}\n`,
    );
  const rawBinding = value(flags, "dispatchBinding");
  const binding =
    rawBinding === undefined
      ? undefined
      : jsonOf(DispatchBindingSchema).safeParse(rawBinding);
  const reservedRunId =
    binding?.success === true &&
    ticket !== undefined &&
    binding.data.ticket === (ticket.name ?? basename(path, ".md")) &&
    (await physicalPath(binding.data.workspace)) === cwd
      ? binding.data.id
      : undefined;
  for (const [index, glob] of (ticket?.writes ?? []).entries()) {
    if (!writeGlob.safeParse(glob).success) {
      add(
        `invalid ticket writes.${index}: ${glob}`,
        "use a relative glob without .., relative to --cd",
      );
      continue;
    }
    const prefix = glob.split(/[*?[\]{}()!]/u, 1)[0] ?? "";
    const parent = dirname(prefix);
    const directory = await stat(resolve(cwd, parent)).catch(() => null);
    if (directory === null || !directory.isDirectory()) {
      const { anchored, missing } = await anchoredWrite(cwd, prefix);
      add(
        `ticket writes.${index}: ${glob} has a missing parent directory: ${parent}`,
        `a writes entry may create one new directory under an existing one: use ${anchored}, or keep ${glob} by first committing a file in ${missing}/ (for example ${missing}/.keep) to the base revision`,
      );
    }
  }
  if (ticket !== undefined && continuationId === undefined) {
    const slug = validateSlug(
      ticket.name ?? basename(path, ".md"),
      "agx ticket new",
    );
    if (slug.isErr())
      add(slug.error.message, "use the suggested agx ticket new command");
  }
  const located = await ticketContext(dirname(resolve(path)));
  if (located.isErr() && InspectionUnavailable.is(located.error))
    return { temporary: located.error };
  const repository =
    located.isOk() && located.value.vcs === undefined
      ? await ticketContext(cwd)
      : located;
  if (repository.isErr() && InspectionUnavailable.is(repository.error))
    return { temporary: repository.error };
  if (repository.isErr() && ConfigInvalid.is(repository.error))
    failures.push(repository.error);
  else if (repository.isErr())
    add(
      repository.error.message,
      "repair the repository, agx.toml and the XDG_CONFIG_HOME/agx/repos/*.toml override",
    );
  else {
    const placement = await ticketPlacement(path, repository.value);
    if (placement !== null)
      add(
        placement,
        "create or move the ticket using agx ticket new in the declared home",
      );
  }
  const worker = await ticketContext(cwd);
  if (worker.isErr() && InspectionUnavailable.is(worker.error))
    return { temporary: worker.error };
  const ctx =
    repository.isOk() && worker.isOk()
      ? {
          ...repository.value,
          base_rev: worker.value.base_rev,
          revision: worker.value.revision,
          vcs: worker.value.vcs,
          verifyAlways: worker.value.verifyAlways,
          workerWriteVcsStore: worker.value.workerWriteVcsStore,
          workerWritable: worker.value.workerWritable,
        }
      : undefined;
  if (worker.isErr() && ConfigInvalid.is(worker.error))
    failures.push(worker.error);
  else if (worker.isErr())
    add(worker.error.message, "repair the --cd repository");
  if (ctx !== undefined && ctx.base_rev === null && ctx.vcs !== undefined)
    add(
      "cannot resolve --cd commit for base_rev",
      "select a tree with a resolvable commit",
    );
  if (ticket !== undefined && worker.isOk()) {
    const config = await resolveAgxConfig(worker.value.root, {
      vcs: worker.value.vcs ?? "none",
    });
    if (config.isErr() && InspectionUnavailable.is(config.error))
      return { temporary: config.error };
    if (config.isErr()) failures.push(config.error);
    else if (config.value.checkTimeoutMs !== undefined)
      (
        await repositoryChecks(
          config.value.checkCommands,
          path,
          cwd,
          config.value.checkTimeoutMs,
        )
      ).forEach((failure) => {
        add(failure, "correct the ticket or repository check and retry");
      });
    // Without --cd the caller is asking about a ticket, not about one prepared tree.
    const absentAtTrunk =
      config.isOk() &&
      worker.value.vcs === "jj" &&
      value(flags, "cd") === undefined
        ? await parentsAbsentAtTrunk(ticket.writes, cwd, config.value.trunk)
        : [];
    process.stderr.write(
      absentAtTrunk.map((warning) => `WARN ${warning}\n`).join(""),
    );
  }
  const premise_commits: { premise: string; commit: string }[] = [];
  if (ticket !== undefined && ctx !== undefined) {
    if (ticket.base_rev !== undefined && ticket.base_rev !== ctx.base_rev)
      add(
        `base_rev mismatch: ticket ${resolve(path)}, declared ${ticket.base_rev}, repository ${ctx.root}, worker ${cwd} commit ${ctx.base_rev ?? "unavailable"}`,
        "update base_rev or select the intended --cd commit",
      );
    let temporary: InspectionUnavailable | undefined;
    const premises = checkPremises(
      ticket.premises?.filter(
        (premise) => ctx.vcs !== "git" || !premise.startsWith("rev:"),
      ),
      cwd,
      {
        budgetMs: PREFLIGHT_PREMISE_BUDGET_MS,
        onTimeout: (argv, directory, milliseconds) => {
          temporary = inspectionTimeout(
            "PREFLIGHT_PREMISE_BUDGET_MS",
            milliseconds,
            argv,
            directory,
          );
        },
        onTemporaryFailure: (argv, directory, output) => {
          temporary = new InspectionUnavailable({
            message:
              output.trim() === ""
                ? `inspection unavailable; command=${JSON.stringify(argv)}; cwd=${directory}; exit=75; no stderr`
                : output.trim().replaceAll(/[\r\n]+/gu, "; "),
          });
        },
      },
    );
    if (temporary !== undefined) return { temporary };
    for (const detail of premises.status === "missing" ? premises.details : [])
      add(
        `missing premises in --cd tree: ${detail}`,
        "restore the premise or correct the ticket/--cd tree",
      );
    if (premises.status === "timeout")
      add(
        "premise inspection command failed",
        "repair the premise command and retry",
      );
  }
  for (const premise of ticket !== undefined && ctx !== undefined
    ? (ticket.premises ?? [])
    : []) {
    if (ctx === undefined) continue;
    let premiseReference = /^(?:rev|bookmark):(.+)$/u.exec(premise)?.[1];
    if (
      ctx.vcs === "git" &&
      premise.startsWith("bookmark:") &&
      premiseReference !== undefined
    ) {
      const at = premiseReference.lastIndexOf("@");
      premiseReference =
        at < 0
          ? `refs/heads/${premiseReference}`
          : `refs/remotes/${premiseReference.slice(at + 1)}/${premiseReference.slice(0, at)}`;
    }
    const commit =
      premiseReference === undefined
        ? ctx.base_rev
        : await ctx.revision(premiseReference);
    if (InspectionUnavailable.is(commit)) return { temporary: commit };
    if (
      commit === null &&
      premiseReference === undefined &&
      ctx.vcs === undefined
    )
      continue;
    if (commit === null)
      add(
        `cannot resolve premise commit: ${premise}`,
        "restore the revision or correct the premise",
      );
    else premise_commits.push({ premise, commit });
  }
  const holder = await runningWorkspaceRun(cwd, reservedRunId);
  if (holder !== undefined)
    add(
      `workspace ${cwd} already has running run ${holder.id}`,
      "wait for that run to end or select another --cd workspace",
    );
  for (const { path: lockPath, ageMs } of ownerlessRefLocks(cwd))
    add(
      `ownerless Git ref lock(s) block dispatch: ${lockPath} age=${Math.floor(ageMs / 1000)}s`,
      "Confirm no holder, then repair with: rip <path>",
    );
  const environment = verificationEnvironment(
    cwd,
    process.env,
    {},
    (reason) => {
      add(
        reason,
        `inspect the target configuration, then run mise trust in ${cwd}`,
      );
    },
  );
  if (InspectionUnavailable.is(environment)) return { temporary: environment };
  let continuedSandbox: string | undefined;
  if (
    continuationId !== undefined &&
    value(flags, "sandbox") === undefined &&
    ticket?.sandbox === undefined
  ) {
    const previous = (await foldedRuns()).find(
      (run) => run.id === continuationId,
    );
    const recorded = await recordedSandbox(previous);
    if (recorded.isErr())
      add(
        recorded.error.message,
        "repair the continued run sandbox record or specify --sandbox",
      );
    else continuedSandbox = recorded.value;
  }
  const resolvedSandbox = resolveSandbox(
    value(flags, "sandbox"),
    ticket?.sandbox,
    continuedSandbox,
    worker.isOk() ? worker.value.workerSandbox : undefined,
  );
  const { sandbox } = resolvedSandbox;
  let sandbox_source = resolvedSandbox.sandbox_source;
  const parsedSandbox = Sandbox.safeParse(sandbox);
  if (!parsedSandbox.success)
    add(
      "--sandbox must be none, read-only, or workspace-write",
      "choose a supported sandbox",
    );
  if (ticket !== undefined && parsedSandbox.success) {
    const sandboxNeeds = await inspectSandboxNeeds(
      cwd,
      parsedSandbox.data,
      ticket.writes,
      ticket.verify,
      ctx?.verifyAlways,
      { writeVcsStore: ctx?.workerWriteVcsStore === true },
    );
    for (const warning of sandboxNeeds.warnings)
      process.stderr.write(`${warning}\n`);
    failures.push(...sandboxNeeds.refusals);
  }
  if (binding?.success === false)
    add(
      `invalid dispatch binding: ${binding.error.message}`,
      "dispatch again to create a valid binding",
    );
  if (
    binding?.success === true &&
    (binding.data.ticket !== (ticket?.name ?? basename(path, ".md")) ||
      resolve(binding.data.workspace) !== cwd)
  )
    add(
      "dispatch binding does not match the ticket and --cd workspace",
      "dispatch again for the intended ticket and workspace",
    );
  const source = value(flags, "sandboxSource");
  if (source !== undefined) {
    const parsedSource = SandboxSource.safeParse(source);
    if (
      !parsedSource.success ||
      binding?.success !== true ||
      value(flags, "sandbox") === undefined
    )
      add(
        "--sandbox-source requires a dispatch binding, a sandbox and a supported source",
        "use agx worker dispatch",
      );
    else sandbox_source = parsedSource.data;
  }
  const supersedes = value(flags, "supersedes") ?? ticket?.supersedes;
  if (continuationId !== undefined && supersedes !== undefined)
    add(
      "supersedes and --continue are mutually exclusive",
      "choose replacement or continuation",
    );
  if (
    supersedes !== undefined &&
    !(await foldedRuns()).some((prior) => prior.id === supersedes)
  )
    add(
      `cannot supersede unknown run ${supersedes}`,
      "select an existing run id from agx worker ls",
    );
  const loaded = await loadRoster();
  // A configuration refusal (for example retired .agx.toml) already names the cause; the roster
  // loader re-reports the same failure, so it is not added a second time.
  if (
    loaded.isErr() &&
    failures.every((failure) => typeof failure === "string")
  )
    add(
      `cannot read dispatch roster: ${loaded.error.message}`,
      "repair AGX_CONFIG or its policy",
    );
  const pinned =
    continuationId === undefined
      ? undefined
      : await pinContinuation(continuationId, path, undefined, (reason) => {
          add(reason, `start a fresh run with: agx worker run ${path}`);
        });
  const capacityPrevious =
    continuationId === undefined
      ? undefined
      : (await foldedRuns()).find(
          (prior) =>
            prior.id === continuationId && prior.outcome === "capacity",
        );
  if (
    loaded.isOk() &&
    (continuationId === undefined || capacityPrevious !== undefined) &&
    ticket !== undefined
  ) {
    const usage = await readRouteUsage(
      undefined,
      exhaustionPolicy(loaded.value.roster.auto),
    );
    const minimumTb4 = ticket.capabilities.some((tag) =>
      ["terminal-agentic", "long-tool-loop"].includes(tag),
    )
      ? 30
      : undefined;
    const maskedRows = await earlyQuitRows(
      ticket.name ?? basename(path, ".md"),
      cwd,
    );
    if (capacityPrevious !== undefined) {
      const previousRow = loaded.value.roster.choice.find(
        (row) => row.id === capacityPrevious.row,
      );
      maskedRows.push(
        capacityPrevious.row,
        ...loaded.value.roster.choice
          .filter(
            (row) =>
              previousRow !== undefined &&
              row.route === previousRow.route &&
              row.model === previousRow.model,
          )
          .map((row) => row.id),
      );
    }
    const eligible = loaded.value.roster.choice.filter(
      (row) =>
        !maskedRows.includes(row.id) &&
        loaded.value.roster.auto.routes.includes(row.route) &&
        (minimumTb4 === undefined || (row.tb4 ?? 0) >= minimumTb4),
    );
    if (eligible.length === 0)
      add(
        `no roster row satisfies required capabilities (${routeFilterLabel(loaded.value.roster.auto)})`,
        "correct capabilities or the dispatch roster",
      );
    else if (!eligible.some((row) => usage[row.route].available))
      add(
        "all capability-eligible routes are at their subscription limit",
        "wait for subscription reset or enable an available route",
      );
  }
  return {
    temporary: undefined,
    environment,
    failures,
    ticket,
    prose: parsed?.success === true ? parsed.prose : "",
    bytes,
    ctx,
    premise_commits,
    sandbox: parsedSandbox.success ? parsedSandbox.data : "workspace-write",
    sandbox_source,
    binding: binding?.success === true ? binding.data : undefined,
    pinned,
    loaded,
  };
}

export const failureTexts = (failures: (string | ConfigFailure)[]): string[] =>
  failures.map((failure) =>
    typeof failure === "string" ? failure : failure.message,
  );

export function printPreflightFailures(
  failures: (string | ConfigFailure)[],
): number {
  const lines = failures.map((failure) =>
    typeof failure === "string" ? `agx: ${failure}` : failure.message,
  );
  for (const line of new Set(lines)) {
    const text = `${line.replaceAll(/[\r\n]+/gu, "; ")}; check=launch-premises expected=satisfied observed=refused\n`;
    fatalMessages.push(text);
    process.stderr.write(text);
  }
  return 2;
}

/** Durable mechanical refusal; never creates a run or routing request. */
export function recordRefusal(
  path: string,
  cwd: string,
  bytes: Uint8Array | null,
  failures: (string | ConfigFailure)[],
  env = process.env,
): void {
  append(
    {
      kind: "refusal",
      id: randomUUID(),
      at: now(),
      ticket_path: resolve(path),
      cwd,
      ticket_sha256:
        bytes === null
          ? null
          : createHash("sha256").update(bytes).digest("hex"),
      violations: failureTexts(failures),
    },
    stateDir(env),
  );
}

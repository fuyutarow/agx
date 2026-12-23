import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { VerifyResult } from "#src/next/verify.ts";
import { listingProgress } from "#src/next/listing-progress.ts";
import { userInfo } from "node:os";
import { sendSignal } from "@agx/shared/system.ts";
import { leaseFor } from "#src/next/lease.ts";
import { measureRunDir, type ListedRun } from "#src/next/run-state.ts";
import { ReapResult, reapRun } from "#src/next/reap.ts";
import { scheduleEndNotice } from "#src/next/end-notice.ts";
import { resolveRunId } from "#src/next/run-id.ts";
import {
  acquireWorkspaceLock,
  append,
  events,
  foldedRuns,
  now,
  stateDir,
} from "#src/next/store.ts";

const refuse = (message: string, exit = 2) => {
  process.stderr.write(`agx worker stop: ${message}\n`);
  return exit;
};

function mergeProcesses<T extends { pid: number }>(left: T[], right: T[]): T[] {
  return [
    ...new Map([...left, ...right].map((item) => [item.pid, item])).values(),
  ];
}

/** Only a recorded live lease authorizes an effect on a process or unit. */
export async function stopRun(selector: string): Promise<number> {
  const resolved = resolveRunId(await foldedRuns(), selector);
  if (resolved.kind === "error") return refuse(resolved.error);
  const run = (await listingProgress([resolved.row]))[0];
  if (run === undefined) return refuse(`unknown run '${resolved.row.id}'`);
  const lock = await acquireWorkspaceLock(`agx-stop:${run.id}`);
  if (lock.isErr()) return refuse(`stop already in progress for ${run.id}`);
  await using _cleanup = { [Symbol.asyncDispose]: lock.value.release };
  return await stopOwnedRun(run);
}

async function stopOwnedRun(run: ListedRun): Promise<number> {
  const recordedEnd = events().findLast(
    (event) => event.id === run.id && event.kind === "ended",
  );
  if (recordedEnd?.kind === "ended") {
    await reapEndedRun(run, recordedEnd);
    return reportAlreadyEnded(run.id, recordedEnd.outcome, recordedEnd.at);
  }
  if (run.state !== "running") {
    if (run.ended_at !== null)
      return reapThenAlreadyEnded(run, run.outcome, run.ended_at);
    return refuse(
      `run ${run.id} has inferred outcome ${run.outcome} without a recorded end time; no signal sent`,
      1,
    );
  }
  const lease = run.lease;
  if (lease === undefined || lease.pid <= 1 || lease.start === null)
    return refuse(
      `run ${run.id} has no verifiable process lease; no signal sent`,
    );
  const current = await leaseFor(lease.pid, lease.unit);
  if (current.start !== lease.start)
    return refuse(`run ${run.id} owner is gone or replaced; no signal sent`);
  const systemctl = Bun.which("systemctl");
  if (lease.unit !== null) {
    if (systemctl === null)
      return refuse("systemctl unavailable; no signal sent");
    const probe = Bun.spawn(
      [
        systemctl,
        "--user",
        "show",
        lease.unit,
        "--property=MainPID",
        "--value",
      ],
      {
        stdout: "pipe",
        stderr: "ignore",
        timeout: 2000,
      },
    );
    const [exit, pid] = await Promise.all([
      probe.exited,
      new Response(probe.stdout).text(),
    ]);
    // agx's launcher may be MainPID while the leased worker is its child.
    // Unit membership, together with the verified process start, proves ownership.
    let member = exit === 0 && pid.trim() === String(lease.pid);
    if (!member && exit === 0 && process.platform === "linux") {
      const group = Bun.spawn(
        [
          systemctl,
          "--user",
          "show",
          lease.unit,
          "--property=ControlGroup",
          "--value",
        ],
        { stdout: "pipe", stderr: "ignore", timeout: 2000 },
      );
      const [groupExit, groupText, cgroup] = await Promise.all([
        group.exited,
        new Response(group.stdout).text(),
        Bun.file(`/proc/${lease.pid}/cgroup`)
          .text()
          .catch(() => ""),
      ]);
      const path = groupText.trim();
      member =
        groupExit === 0 &&
        path.startsWith("/") &&
        path !== "/" &&
        cgroup.split("\n").some((line) => {
          const [hierarchy, controllers, ...parts] = line.split(":");
          const owned = parts.join(":");
          return (
            (hierarchy === "0" ||
              controllers?.split(",").includes("name=systemd") === true) &&
            (owned === path || owned.startsWith(`${path}/`))
          );
        });
    }
    if (!member)
      return refuse(
        `unit ${lease.unit} no longer owns run ${run.id}; no signal sent`,
      );
  }
  const actor =
    process.env["AGX_DISPATCHER_SESSION"] ??
    process.env["CLAUDE_CODE_SESSION_ID"] ??
    process.env["CODEX_SESSION_ID"] ??
    `${userInfo().username}:pid:${process.pid}`;
  append({
    kind: "stop-requested",
    id: run.id,
    at: now(),
    stopped_by: actor,
    vendor_session: run.vendor_session,
  });
  process.stderr.write(`agx worker stop: stopping ${run.id}\n`);
  let systemctlFailure: string | undefined;
  if (lease.unit !== null && systemctl !== null) {
    const result = await stopSystemdUnit(run, actor, lease.unit, systemctl);
    systemctlFailure = result.failure;
    if (result.terminal !== undefined) return result.terminal;
  } else {
    // Revalidate immediately before the signal; never fall back to an unverified PID.
    if ((await leaseFor(lease.pid, null)).start !== lease.start)
      return refuse(`run ${run.id} owner changed; no signal sent`);
    const sent = sendSignal(lease.pid, "SIGTERM");
    if (sent.isErr())
      return refuse(`cannot signal run ${run.id}: ${sent.error.message}`);
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const currentEnd = events().findLast(
      (event) => event.id === run.id && event.kind === "ended",
    );
    if (currentEnd?.kind === "ended")
      return reportEndStateAfterReap(run, actor, currentEnd);
    const observed = await leaseFor(lease.pid, lease.unit);
    if (observed.start === lease.start) {
      await Bun.sleep(50);
      continue;
    }
    return reportEndStateAfterReap(run, actor, await recordStopped(run, actor));
  }
  const finalEnd = events().findLast(
    (event) => event.id === run.id && event.kind === "ended",
  );
  if (finalEnd?.kind === "ended")
    return reportEndStateAfterReap(run, actor, finalEnd);
  if (systemctlFailure !== undefined)
    return refuse(
      `cannot stop ${lease.unit}: ${systemctlFailure}; inspect with agx worker ls ${run.id}`,
      1,
    );
  return refuse(
    `run ${run.id} did not stop within 5s; inspect with agx worker ls ${run.id}`,
  );
}

async function reapThenAlreadyEnded(
  run: ListedRun,
  outcome: string | null | undefined,
  endedAt: string | null | undefined,
): Promise<number> {
  await reapEndedRun(run);
  return reportAlreadyEnded(run.id, outcome, endedAt);
}

async function reportEndStateAfterReap(
  run: ListedRun,
  actor: string,
  ended: Parameters<typeof reportEndState>[2],
): Promise<number> {
  await reapEndedRun(run, ended);
  return reportEndState(run, actor, ended);
}

async function reapEndedRun(
  run: ListedRun,
  ended?: Parameters<typeof reportEndState>[2],
): Promise<void> {
  const runDir = join(stateDir(), "runs", run.id);
  mkdirSync(runDir, { recursive: true });
  const reportPath = join(runDir, "report.json");
  const parsed = existsSync(reportPath)
    ? jsonOf(z.record(z.string(), z.unknown())).safeParse(
        readFileSync(reportPath, "utf8"),
      )
    : undefined;
  const prior = parsed?.success === true ? parsed.data : {};
  const priorReap = ReapResult.safeParse(prior);
  const endedReap = ReapResult.safeParse(ended);
  const existingReap = priorReap.success ? priorReap : endedReap;
  const fresh = await reapRun(runDir);
  const priorReaped = existingReap.success
    ? existingReap.data.reaped.processes
    : [];
  const processes = mergeProcesses(priorReaped, fresh.reaped.processes);
  const survivors = mergeProcesses(
    existingReap.success ? existingReap.data.survivors : [],
    fresh.survivors,
  );
  const reap = {
    reaped: { count: processes.length, processes },
    survivors,
    reap_status:
      existingReap.success &&
      existingReap.data.reap_status !== "complete" &&
      fresh.reap_status === "complete"
        ? existingReap.data.reap_status
        : fresh.reap_status,
  };
  const report = { ...prior, ...reap };
  writeFileSync(reportPath, `${JSON.stringify(report)}\n`);
  reportReap(fresh);
}

async function stopSystemdUnit(
  run: ListedRun,
  actor: string,
  unit: string,
  systemctl: string,
): Promise<{ failure: string | undefined; terminal: number | undefined }> {
  const child = Bun.spawn([systemctl, "--user", "stop", unit], {
    stdout: "ignore",
    stderr: "pipe",
    timeout: 10000,
  });
  const [exit, error] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (exit === 0) return { failure: undefined, terminal: undefined };
  const stderr = error.trim();
  const failure =
    stderr !== "" ? stderr : `systemctl exited with status ${exit}`;
  const ended = events().findLast(
    (event) => event.id === run.id && event.kind === "ended",
  );
  if (ended?.kind === "ended")
    return { failure, terminal: reportEndState(run, actor, ended) };
  // A failed stop may still have signalled the owner. Observe the lease in the
  // bounded stop loop before deciding whether the failure prevented stopping.
  return { failure, terminal: undefined };
}

function reportAlreadyEnded(
  runId: string,
  outcome: string | null | undefined,
  endedAt: string | null | undefined,
): number {
  process.stderr.write(
    `run ${runId} already ended (outcome=${outcome ?? "unknown"}, ended_at=${endedAt ?? "unknown"}); nothing to stop\n`,
  );
  return 0;
}

function reportStopped(
  runId: string,
  actor: string,
  session: string | null,
): number {
  process.stdout.write(
    session === null
      ? `stopped ${runId} by ${actor}; not continuable because no vendor session had started\n`
      : `stopped ${runId} by ${actor}; continuable with vendor session ${session}\n`,
  );
  return 0;
}

function reportEndState(
  run: ListedRun,
  actor: string,
  ended: {
    outcome?: string | null | undefined;
    at?: string | null | undefined;
    vendor_session?: string | null | undefined;
    stopped_by?: string | undefined;
  },
): number {
  if (ended.outcome === "stopped")
    return reportStopped(
      run.id,
      ended.stopped_by ?? actor,
      ended.vendor_session ?? null,
    );
  return reportAlreadyEnded(
    run.id,
    ended.outcome ?? run.outcome,
    ended.at ?? run.ended_at,
  );
}

async function recordStopped(run: ListedRun, actor: string) {
  const end = events().findLast((e) => e.id === run.id && e.kind === "ended");
  if (end?.kind === "ended") return end;
  const runDir = join(stateDir(), "runs", run.id);
  mkdirSync(runDir, { recursive: true });
  const progressPath = join(runDir, "verify-progress.json");
  const parsed = existsSync(progressPath)
    ? jsonOf(
        z.object({
          completed: z.array(VerifyResult),
          active: z
            .object({ cmd: z.string(), log_path: z.string() })
            .optional(),
        }),
      ).safeParse(readFileSync(progressPath, "utf8"))
    : undefined;
  const progress = parsed?.success === true ? parsed.data : undefined;
  const verify = [
    ...(progress?.completed ?? []),
    ...(progress?.active === undefined
      ? []
      : [{ ...progress.active, exit: 143, kind: "interrupted" as const }]),
  ];
  const reapResult = await reapRun(runDir);
  const reportPath = join(runDir, "report.json");
  const resultFile = join(runDir, "result.md");
  writeFileSync(
    reportPath,
    `${JSON.stringify({ ...reapResult, outcome: "stopped", result: existsSync(resultFile) ? resultFile : "unknown", verify, ...(parsed !== undefined && !parsed.success ? { verify_state: "unknown" } : {}) })}\n`,
  );
  reportReap(reapResult);
  const endedAt = now();
  const runDirSize = measureRunDir(runDir);
  const endNotice = scheduleEndNotice({
    ...reapResult,
    id: run.id,
    ticket: run.ticket,
    dispatcher: run.dispatcher_session,
    startedAt: run.started_at,
    endedAt,
    outcome: "stopped",
    exit: 143,
    resultPath: reportPath,
    verifyExits: verify.map((item) => item.exit),
    runDirSize,
  });
  const stopped = {
    kind: "ended",
    ...reapResult,
    id: run.id,
    at: endedAt,
    run_dir_bytes: runDirSize.bytes,
    end_notice: endNotice,
    exit: 143,
    outcome: "stopped",
    signal: "SIGTERM",
    stopped_by: actor,
    report_path: reportPath,
    vendor_session: run.vendor_session,
    verify,
  } satisfies Parameters<typeof append>[0];
  append(stopped);
  return stopped;
}

function reportReap(reap: Awaited<ReturnType<typeof reapRun>>): void {
  const processes = [...reap.reaped.processes, ...reap.survivors];
  if (processes.length > 0)
    process.stderr.write(
      `agx worker stop: reaped/surviving processes: ${[...new Map(processes.map((item) => [item.pid, item])).values()].map(({ pid, argv0 }) => `${pid} ${argv0}`).join(", ")}\n`,
    );
}

import type { Result } from "better-result";
import {
  onPath,
  type PathError,
  ProcessGone,
  sendSignal,
} from "@agx/shared/system.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { z } from "@agx/shared/zod.ts";

export const ReapProcess = z.object({ pid: z.number(), argv0: z.string() });
export const ReapResult = z.object({
  reaped: z.object({ count: z.number(), processes: z.array(ReapProcess) }),
  survivors: z.array(ReapProcess),
  reap_status: z.string(),
});
export type ReapResult = z.output<typeof ReapResult>;
type Candidate = { pid: number; argv0: string; start: string };

/** The process if it carries the run's mark; a process that ended or is not readable is an error. */
function inspect(
  pid: number,
  runDir: string,
): Result<Candidate | null, PathError> {
  const path = `/proc/${pid}`;
  return onPath(path, () => {
    if (pid === process.pid || statSync(path).uid !== process.getuid?.())
      return null;
    if (
      !readFileSync(`${path}/environ`, "utf8")
        .split("\0")
        .includes(`AGX_RUN_DIR=${runDir}`)
    )
      return null;
    const stat = readFileSync(`${path}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = fields[19];
    if (fields[0] === "Z" || start === undefined) return null;
    const argv0 = readFileSync(`${path}/cmdline`, "utf8").split("\0")[0] ?? "";
    return { pid, argv0, start };
  });
}

function scan(runDir: string, deadline: number, errors: string[]): Candidate[] {
  const found: Candidate[] = [];
  for (const entry of readdirSync("/proc")) {
    if (performance.now() >= deadline) {
      errors.push("scan deadline exceeded");
      break;
    }
    if (!/^\d+$/u.test(entry)) continue;
    const candidate = inspect(Number(entry), runDir);
    if (candidate.isOk() && candidate.value !== null)
      found.push(candidate.value);
  }
  return found;
}

function signal(
  items: Candidate[],
  kind: NodeJS.Signals,
  runDir: string,
  deadline: number,
  errors: string[],
): void {
  for (const item of items) {
    if (performance.now() >= deadline) {
      errors.push("signal deadline exceeded");
      break;
    }
    const current = inspect(item.pid, runDir);
    if (current.isErr() || current.value?.start !== item.start) continue;
    const sent = sendSignal(item.pid, kind);
    if (sent.isOk() || ProcessGone.is(sent.error)) continue;
    errors.push(`pid ${item.pid}: ${sent.error.message}`);
  }
}

/** Only processes with this exact inherited mark and uid are eligible for a signal. */
async function performReap(runDir: string): Promise<ReapResult> {
  const result: ReapResult = {
    reaped: { count: 0, processes: [] },
    survivors: [],
    reap_status: "complete",
  };
  if (process.platform !== "linux")
    return { ...result, reap_status: "not performed: non-Linux" };
  const deadline = performance.now() + 8000;
  const errors: string[] = [];
  const scanning = () => onPath("/proc", () => scan(runDir, deadline, errors));
  const first = scanning();
  if (first.isErr())
    return { ...result, reap_status: `failed: ${first.error.message}` };
  const initial = first.value;
  signal(initial, "SIGTERM", runDir, deadline, errors);
  const termDeadline = Math.min(deadline, performance.now() + 5000);
  let alive = initial;
  while (alive.length > 0 && performance.now() < termDeadline) {
    await Bun.sleep(50);
    const current = scanning();
    if (current.isErr()) {
      errors.push(current.error.message);
      break;
    }
    alive = initial.filter((p) =>
      current.value.some((c) => c.pid === p.pid && c.start === p.start),
    );
  }
  signal(alive, "SIGKILL", runDir, deadline, errors);
  if (alive.length > 0) await Bun.sleep(50);
  const final = scanning();
  if (final.isErr()) {
    errors.push(final.error.message);
    result.survivors = alive;
  } else {
    result.survivors = final.value.map(({ pid, argv0 }) => ({ pid, argv0 }));
    result.reaped.processes = initial
      .filter(
        (p) => !final.value.some((c) => c.pid === p.pid && c.start === p.start),
      )
      .map(({ pid, argv0 }) => ({ pid, argv0 }));
    result.reaped.count = result.reaped.processes.length;
  }
  if (errors.length > 0) result.reap_status = `failed: ${errors.join("; ")}`;
  return result;
}

/** Failures are reported without changing the run outcome. */
export async function reapRun(runDir: string): Promise<ReapResult> {
  return performReap(runDir).catch((error: unknown) => ({
    reaped: { count: 0, processes: [] },
    survivors: [],
    reap_status: `failed: ${String(error)}`,
  }));
}

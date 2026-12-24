import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DoctorRecord, WorkspaceDoctorSummary } from "#src/doctor-record.ts";
import { stateDir } from "#src/state-dir.ts";
import { z } from "#src/zod.ts";

export const doctorTools = ["agx-worker", "agx-ws", "agx-ticket"] as const;
const count = z.number().int().nonnegative();
const FileState = z
  .object({
    size: z.number(),
    ino: z.number(),
    dev: z.number(),
    mtimeMs: z.number(),
  })
  .nullable();
const DoctorSources = z.object({ records: FileState, workspaces: FileState });
type DoctorSources = z.output<typeof DoctorSources>;
export const DoctorAggregate = z.object({
  schema: z.literal(1),
  findings: z.array(DoctorRecord),
  workspaces: z.array(WorkspaceDoctorSummary).optional(),
  kinds: z.record(z.string(), count),
  total: count,
  lost: count,
  complete: z.boolean(),
  captured_at: count,
  /** What the findings were made from, taken before the collection: a later change is not covered. */
  sources: DoctorSources.optional(),
  members: z
    .array(
      z.object({
        tool: z.enum(doctorTools),
        exit: z.number().int().nullable(),
        complete: z.boolean(),
      }),
    )
    .length(3),
});
export type DoctorAggregate = z.output<typeof DoctorAggregate>;

/** Private owner snapshot; consumers use agx doctor/status --json. */
export function doctorAggregatePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(stateDir(env), "doctor-aggregate.json");
}

/** The files that findings are made from, as they are now. */
export async function doctorSources(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DoctorSources> {
  const state = async (name: string) =>
    FileState.safeParse(await stat(join(stateDir(env), name)).catch(() => null))
      .data ?? null;
  const [records, workspaces] = await Promise.all([
    state("records.jsonl"),
    state("workspace-verdicts.json"),
  ]);
  return { records, workspaces };
}

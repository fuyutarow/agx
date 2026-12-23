import { Result, TaggedError } from "better-result";
import { z } from "#src/zod.ts";

export const DoctorRecord = z.object({
  tool: z.string().min(1),
  object: z.string().min(1),
  finding: z.string().min(1),
  remedy: z.string().min(1),
  size_bytes: z.number().int().nonnegative().optional(),
});
export const WorkspaceDoctorSummary = z.object({
  type: z.literal("workspace_summary"),
  repo: z.string(),
  workspace_count: z.number().int().nonnegative(),
  unjudged_returned_runs: z.number().int().nonnegative(),
  oldest_unjudged_age_hours: z.number().nonnegative().nullable(),
  unjudged_warn_hours: z.number().nonnegative(),
});
export type WorkspaceDoctorSummary = z.output<typeof WorkspaceDoctorSummary>;
export type DoctorRecord = z.output<typeof DoctorRecord>;

/** A classifier row does not have the published columns. */
export class DoctorRowInvalid extends TaggedError("DoctorRowInvalid")<{
  message: string;
}> {}

/** Keep classifier inventory columns internal; publish one validated JSONL shape. */
export function doctorOutput(
  lines: string[],
): Result<string, DoctorRowInvalid> {
  const records: string[] = [];
  for (const line of lines) {
    const [tool, repo, object, finding, remedy] = line.split("\t");
    const parsed = DoctorRecord.safeParse({
      tool,
      object:
        repo === undefined || object === undefined
          ? undefined
          : `${repo}/${object}`,
      finding,
      remedy,
    });
    if (!parsed.success)
      return Result.err(
        new DoctorRowInvalid({ message: parsed.error.message }),
      );
    records.push(JSON.stringify(parsed.data));
  }
  return Result.ok(records.length === 0 ? "" : `${records.join("\n")}\n`);
}

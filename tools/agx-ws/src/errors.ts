// What agx ws can refuse, by what the caller does next. The exit code of the command follows from the tag (ws.ts).
import { Result, TaggedError } from "better-result";
import { type CommandNotStarted, type PathError } from "@agx/shared/system.ts";
import type { ConfigFailure } from "@agx/shared/agx-config.ts";
import type { DoctorRowInvalid } from "@agx/shared/doctor-record.ts";
import type { SlugInvalid } from "@agx/shared/slug.ts";

/** The command stopped before the effect it names; the message says what to repair or that nothing was changed. */
export class WorkspaceRefused extends TaggedError("WorkspaceRefused")<{
  message: string;
}> {}

/** A child command failed or ran out of time; the command exits with the child's code. */
export class StepFailed extends TaggedError("StepFailed")<{
  message: string;
  code: number;
}> {}

/** The repository still has the retired .ws.toml; the message holds the configuration that replaces it. */
export class LegacyConfigFound extends TaggedError("LegacyConfigFound")<{
  message: string;
}> {}

export type WorkspaceError =
  | WorkspaceRefused
  | StepFailed
  | LegacyConfigFound
  | ConfigFailure
  | CommandNotStarted
  | SlugInvalid
  | DoctorRowInvalid
  | PathError;

export const refuse = (message: string) =>
  Result.err(new WorkspaceRefused({ message }));

import { Result, TaggedError } from "better-result";
import { projectSlug } from "#src/agent-name.ts";

/** The name does not follow the rule; the message offers one that does. */
export class SlugInvalid extends TaggedError("SlugInvalid")<{
  message: string;
}> {}

/** Validate a new workspace, ticket or dispatch name; never silently rename it. */
export function validateSlug(
  slug: string,
  creator: string,
): Result<string, SlugInvalid> {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)
    ? Result.ok(slug)
    : Result.err(
        new SlugInvalid({
          message: `invalid slug '${slug}': use lowercase ASCII words joined by hyphens; try ${creator} ${projectSlug(slug)}`,
        }),
      );
}

import { Result } from "better-result";

/** The error of a failed result, or undefined for a success: an assertion on it fails for a success instead of being skipped. */
export function errorOf<T, E>(result: Result<T, E>): E | undefined {
  return result.isErr() ? result.error : undefined;
}

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The one name of a place that symlinks give several names. A directory is given it where it enters a command, so that
 * two names of one workspace compare as equal. A path that does not exist yet keeps the name it has.
 */
export const physicalPath = async (path: string): Promise<string> =>
  realpath(path).catch(() => resolve(path));

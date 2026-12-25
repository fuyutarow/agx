import { dirname } from "node:path";

/**
 * The checkout of agx that this file is in: for its tests and tools, which name its files from here. A released agx is one file and has
 * no checkout, so nothing that ships may import this.
 */
export const REPO_ROOT = dirname(dirname(dirname(import.meta.dir)));

// Avoid routine snapshot/import/export and divergent-operation reconciliation.
// These flags are NOT a write barrier: readonlyCommand supplies kernel denial.
export const JJ_READ_ARGS = ["--ignore-working-copy", "--at-operation=@"];

const REREAD_EVERY_MS = 100;
const REREAD_FOR_MS = 10_000;

/**
 * Two jj commands that started from the same operation leave two heads for a moment. The next command joins them, for which it
 * takes a lock in the repository; a read-only one may not, and jj refuses to read. The writer joins them itself right after.
 */
export const operationsMeet = (stderr: string): boolean =>
  stderr.includes("Failed to lock operation heads store");

/** Reads again while operations meet. When nobody joins them in time, the last refusal is the answer. */
export async function readPastWriters<T>(
  read: () => Promise<T>,
  stderrOf: (result: T) => string,
): Promise<T> {
  const until = performance.now() + REREAD_FOR_MS;
  for (;;) {
    const result = await read();
    if (!operationsMeet(stderrOf(result)) || performance.now() >= until)
      return result;
    await Bun.sleep(REREAD_EVERY_MS);
  }
}

/** The same for a caller that cannot wait for a promise; its own time box ends it. */
export function readPastWritersSync<T>(
  read: () => T,
  outputOf: (result: T) => string,
  timeoutMs: number,
): T {
  const until = performance.now() + Math.min(timeoutMs, REREAD_FOR_MS);
  for (;;) {
    const result = read();
    if (!operationsMeet(outputOf(result)) || performance.now() >= until)
      return result;
    Bun.sleepSync(REREAD_EVERY_MS);
  }
}

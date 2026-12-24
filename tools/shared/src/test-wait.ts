import { expect } from "bun:test";

/** Long enough that only a wait that will never end reaches it. It is no statement about speed. */
const NEVER_MS = 60_000;

/**
 * Waits until something holds. Tests use this instead of a limit of their own: how long a machine takes to get there is
 * not what they promise, and a limit that is short enough to matter fails on a busy one.
 */
export async function waitUntil(
  what: string,
  holds: () => boolean | Promise<boolean>,
): Promise<void> {
  const started = performance.now();
  while (!(await holds())) {
    if (performance.now() - started > NEVER_MS)
      expect.unreachable(`it never came to this: ${what}`);
    await Bun.sleep(10);
  }
}

// CLI lifetime, including lock waits, filesystem awaits and final output delivery.
import { Result } from "better-result";
import { errorMessage } from "@agx/shared/system.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "@agx/shared/zod.ts";

const context = new AsyncLocalStorage<{
  step: string;
  children: Set<() => void>;
}>();
const Timeout = z.coerce.number().int().positive().max(2_147_483_647);
export const ADD_TIMEOUT_MS = 900_000;

/** agx ws add's whole-command deadline under `env`, or undefined when WS_ADD_TIMEOUT_MS is invalid. */
export function addTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const timeout = Timeout.safeParse(env["WS_ADD_TIMEOUT_MS"] ?? ADD_TIMEOUT_MS);
  return timeout.success ? timeout.data : undefined;
}

/** Logical phases persist; a nested subprocess restores its enclosing phase on return. */
export function enterStep(step: string): () => void {
  const state = context.getStore();
  if (state === undefined) return () => {};
  const previous = state.step;
  state.step = step;
  return () => {
    state.step = previous;
  };
}

export function watchChild(kill: () => void): () => void {
  const children = context.getStore()?.children;
  children?.add(kill);
  return () => {
    children?.delete(kill);
  };
}

/** Only the CLI owns process exit. Keep a referenced timer until explicit exit, even on success. */
export async function runAddCommand(
  action: () => Promise<void>,
): Promise<void> {
  const timeoutMs = addTimeoutMs();
  if (timeoutMs === undefined) {
    process.stderr.write(
      "ws: WS_ADD_TIMEOUT_MS must be a positive integer of at most 2147483647 milliseconds\n",
    );
    process.exitCode = 2;
    return;
  }
  const state = {
    step: "initialize agx ws add",
    children: new Set<() => void>(),
  };
  // Deliberately referenced: AbortSignal.timeout alone is not a command-lifetime watchdog.
  setTimeout(() => {
    for (const kill of state.children) kill();
    process.stderr.write(
      `ws: whole-command deadline exceeded after ${timeoutMs}ms in step: ${state.step}\n`,
    );
    process.exit(124);
  }, timeoutMs);
  return context.run(state, async () => {
    const result = await Result.tryPromise(action);
    if (result.isErr()) {
      await new Promise<void>((resolve) => {
        process.stderr.write(
          `ws: ${errorMessage(result.error.cause)}\n`,
          () => {
            resolve();
          },
        );
      });
      process.exitCode = 1;
    }
    enterStep("flush command output");
    await Promise.all(
      [process.stdout, process.stderr].map(
        async (stream) =>
          new Promise<void>((resolve) => {
            // Bun acknowledges an empty write before earlier large writes have drained.
            stream.end(() => {
              resolve();
            });
          }),
      ),
    );
    // Do not leave Bun waiting on retained handles after the last awaited step.
    process.exit(process.exitCode ?? 0);
  });
}

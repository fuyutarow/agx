import { basename } from "node:path";

const entrypoints = new Map<string, () => Promise<unknown>>([
  ["agx", async () => import("@agx/agx/agx.ts")],
  ["agx-worker", async () => import("@agx/agx-worker/next/cli.ts")],
  ["agx-ws", async () => import("@agx/agx-ws/ws.ts")],
  ["agx-ticket", async () => import("@agx/agx-ticket/tkt.ts")],
  ["agx-status", async () => import("@agx/agx-status/status.ts")],
  ["jex", async () => import("@agx/jex/jex.ts")],
]);

const command = basename(process.execPath).replace(/\.exe$/iu, "");
const entrypoint = entrypoints.get(command);

if (entrypoint === undefined) {
  process.stderr.write(`FATAL: Unknown suite command: ${command}\n`);
  process.exitCode = 2;
} else {
  Reflect.set(globalThis, "AGX_RELEASE_ENTRYPOINT", command);
  await entrypoint().finally(() => {
    Reflect.deleteProperty(globalThis, "AGX_RELEASE_ENTRYPOINT");
  });
}

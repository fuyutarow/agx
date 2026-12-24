// A loopback Jev stand-in. Routing sends every ticket to Jev before a launch or a check passes, so
// fixtures that expect acceptance need a reachable endpoint that answers with a requirement class
// (mechanical, localized or cross_module) or a return reason. Tests must never reach the real service.
import { expect } from "bun:test";

const processSource = `const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(process.argv.at(-1), { headers: { "content-type": "application/json" } }),
});
process.stdout.write(String(server.port));`;

/**
 * The same in a process of its own, for tests that block their event loop with spawnSync. It resolves when the server
 * listens, however long the machine takes to start it: a run that meets no Jev takes another path.
 */
export async function startFakeJevProcess(worker: Record<string, unknown>) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      processSource,
      JSON.stringify({ answers: { worker } }),
    ],
    { stdout: "pipe", stderr: "inherit", timeout: 120_000 },
  );
  const reader = child.stdout.getReader();
  const listening = await reader.read();
  reader.releaseLock();
  const port = Number(new TextDecoder().decode(listening.value));
  expect(port, "the fake jev listens").toBeGreaterThan(0);
  return { child, port };
}

export function startFakeJev(choice = "mechanical") {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({ answers: { worker: { choice, confidence: 0.9 } } }),
  });
  return {
    url: `http://127.0.0.1:${server.port}/choice`,
    stop: async () => server.stop(true),
  };
}

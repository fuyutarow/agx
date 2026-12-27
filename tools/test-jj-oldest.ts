// The workspace tests under the oldest jj that agx accepts; `mise run test` uses the newer one that the repository pins.
// Their file times add up to minutes, so they run side by side and before a release, not in every check.
import { JJ_VERSION_MIN } from "@agx/shared/jj-version.ts";

const FILES = ["workspace-add", "workspace-rm", "rm-judgement", "trunk-state"];

// No lock file holds this version. Where it cannot be installed, mise only warns and runs the jj of PATH, so ask which one runs.
const OLDEST = ["mise", "exec", `jj@${JJ_VERSION_MIN}`, "--"];
const env = { ...process.env, MISE_LOCKED: "0" };
const asked = Bun.spawnSync([...OLDEST, "jj", "--version"], {
  env,
  stderr: "inherit",
  timeout: 300_000,
});
const version = asked.stdout.toString().trim();
async function testAll(): Promise<number> {
  const exits = await Promise.all(
    FILES.map(async (name) => {
      const child = Bun.spawn(
        [
          ...OLDEST,
          process.execPath,
          "test",
          `./tools/agx-ws/tests/${name}.test.ts`,
        ],
        {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 600_000,
        },
      );
      const [exit, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      process.stdout.write(
        exit === 0
          ? `ok ${name} with jj ${JJ_VERSION_MIN}\n`
          : `FAIL ${name} with jj ${JJ_VERSION_MIN}\n${out}${err}\n`,
      );
      return exit;
    }),
  );
  return exits.every((exit) => exit === 0) ? 0 : 1;
}

if (version.startsWith(`jj ${JJ_VERSION_MIN}`))
  process.exitCode = await testAll();
else {
  process.stderr.write(
    `FATAL: jj ${JJ_VERSION_MIN} is wanted, and this runs: ${version}\n`,
  );
  process.exitCode = 2;
}

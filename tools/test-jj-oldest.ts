// The workspace tests under the oldest jj that agx accepts; `mise run test` uses the newer one that mise.toml pins.
// Their file times add up to minutes, so they run side by side and before a release, not in every check.
import { MIN_JJ_VERSION } from "@agx/shared/jj-version.ts";

const FILES = ["workspace-add", "workspace-rm", "workspace-gc", "trunk-state"];

const exits = await Promise.all(
  FILES.map(async (name) => {
    const child = Bun.spawn(
      [
        "mise",
        "exec",
        `jj@${MIN_JJ_VERSION}`,
        "--",
        process.execPath,
        "test",
        `./tools/agx-ws/tests/${name}.test.ts`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 600_000 },
    );
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    process.stdout.write(
      exit === 0
        ? `ok ${name} with jj ${MIN_JJ_VERSION}\n`
        : `FAIL ${name} with jj ${MIN_JJ_VERSION}\n${out}${err}\n`,
    );
    return exit;
  }),
);
process.exitCode = exits.every((exit) => exit === 0) ? 0 : 1;

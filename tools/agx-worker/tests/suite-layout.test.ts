import { expect, test } from "bun:test";
import packageJson from "#package.json" with { type: "json" };
import { COMMANDS } from "#src/next/cli.ts";

test("the run package exposes only the agx-worker bin", () => {
  expect(packageJson.name).toBe("@agx/agx-worker");
  expect(packageJson.version).toMatch(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u,
  );
  expect(packageJson.bin).toStrictEqual({
    "agx-worker": "src/next/cli.ts",
  });
});

// reclaim-runs was added by CHANGELOG 5.4.0 ("Bound worker run directories and add explicit reclaim.").
test("the CLI exposes the run, doctor, and process interface commands", () => {
  expect(COMMANDS.map((entry) => entry.name)).toStrictEqual([
    "dispatch",
    "run",
    "stop",
    "check",
    "ls",
    "judge",
    "stats",
    "doctor",
    "roster",
    "config",
    "host",
    "probe",
    "reclaim-runs",
  ]);
});

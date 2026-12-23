import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fsType } from "#src/workspace.ts";

describe("graveyard filesystem type probe", () => {
  test("uses GNU stat when its form succeeds", async () => {
    const calls: string[][] = [];
    const result = await fsType(tmpdir(), async (cmd) => {
      calls.push(cmd);
      await Promise.resolve();
      return Result.ok({ code: 0, out: "apfs\n", err: "" });
    });

    expect(result).toStrictEqual(Result.ok("apfs"));
    expect(calls).toStrictEqual([["stat", "-f", "-c", "%T", tmpdir()]]);
  });

  test("falls back to BSD stat when GNU stat rejects its form", async () => {
    const calls: string[][] = [];
    const result = await fsType(tmpdir(), async (cmd) => {
      calls.push(cmd);
      await Promise.resolve();
      return calls.length === 1
        ? Promise.resolve(
            Result.ok({ code: 1, out: "", err: "invalid option" }),
          )
        : Promise.resolve(Result.ok({ code: 0, out: "apfs\n", err: "" }));
    });

    expect(result).toStrictEqual(Result.ok("apfs"));
    expect(calls).toStrictEqual([
      ["stat", "-f", "-c", "%T", tmpdir()],
      ["stat", "-f", "%T", tmpdir()],
    ]);
  });
});

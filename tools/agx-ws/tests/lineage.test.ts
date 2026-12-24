import { expect, test } from "bun:test";
import { lineageOf, lineagesOf } from "#src/workspace.ts";

const run = (id: string, folder: string, continues: string | null) => ({
  id,
  state: "ended",
  workspace: folder,
  cwd: `${folder}/inside`,
  continues,
});

test("the lineages found together are those found folder by folder", () => {
  // A fixed pseudo-random sequence: chains, forks, cycles and links to runs that no record holds.
  let seed = 7;
  const pick = (n: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % n;
  };
  for (let round = 0; round < 40; round++) {
    const dirs = Array.from({ length: 6 }, (_, i) => `/nowhere/ws_${i}`);
    const records = Array.from({ length: 30 }, (_, i) =>
      run(
        `r${i}`,
        dirs[pick(8)] ?? "/nowhere/ws_10",
        pick(3) === 0 ? null : `r${pick(34)}`,
      ),
    );
    const together = lineagesOf(records, dirs);
    for (const dir of dirs)
      expect(
        new Set(together.get(dir)?.map((row) => row.id)),
        JSON.stringify(records),
      ).toStrictEqual(new Set(lineageOf(records, dir).map((row) => row.id)));
  }
});

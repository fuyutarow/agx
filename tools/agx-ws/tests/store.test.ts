import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readlink,
  rename,
  symlink,
  utimes,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import {
  baseEnv,
  jj,
  records,
  repo,
  scratch,
  setRecords,
  ws,
  wsDir,
} from "#tests/workspace-fixture.ts";

const ended = (workspace: string, over: object = {}) => ({
  id: "finished",
  state: "ended",
  started_at: "2026-10-23T01:00:00Z",
  ended_at: "2026-10-23T02:00:00Z",
  outcome: "ok",
  workspace,
  judgment: null,
  ...over,
});
const Stored = jsonOf(
  z.object({
    workspace: z.string(),
    commit: z.string(),
    runs: z.array(z.string()),
  }),
);
/** Made and forgotten like a stored commit, then abandoned. */
async function droppedCommit(path: string): Promise<string> {
  const dir = join(dirname(path), "dropped");
  await jj(["workspace", "add", "--name", "dropped", "-r", "main", dir], path);
  await jj(["describe", "-m", "dropped"], dir);
  const commit = (
    await jj(["log", "--no-graph", "-r", "@", "-T", "commit_id"], dir)
  ).out;
  await jj(["workspace", "forget", "dropped"], path);
  expect((await jj(["abandon", commit], path)).code).toBe(0);
  for (const _ of [1, 2]) await jj(["new"], path);
  return commit;
}
const hoursAgo = (hours: number) =>
  Temporal.Now.instant().subtract({ hours }).toString();

/** A workspace with an edit, a new file and an ignored one that is declared regenerable, in a repository that records no new file by itself. */
async function finished(slug: string, policy = "") {
  const path = await repo(
    `trunk = "main"\nregenerable = ["scratch/"]\n${policy}`,
  );
  setRecords([]);
  for (const [key, value] of [
    ["snapshot.auto-track", "none()"],
    ["snapshot.max-new-file-size", "1KiB"],
  ] as const)
    expect((await jj(["config", "set", "--repo", key, value], path)).code).toBe(
      0,
    );
  expect((await ws(["add", slug], path)).code).toBe(0);
  const dir = wsDir(path, slug);
  await Bun.write(join(dir, "a.txt"), "edited\n");
  await Bun.write(join(dir, "found/evidence.md"), "evidence\n");
  await Bun.write(join(dir, ".gitignore"), "scratch/\nnode_modules/\n*.key\n");
  await Bun.write(join(dir, "scratch/tmp.txt"), "ignored\n");
  await Bun.write(join(dir, "node_modules/x/index.js"), "installed\n");
  return { path, dir };
}
const rowOf = (out: string, dir: string) =>
  out
    .split("\n")
    .find((line) => line.startsWith(`${dir}\t`))
    ?.split("\t") ?? [];

test("a finished workspace becomes a commit that holds every file, and comes back from it", async () => {
  const { path, dir } = await finished("done");
  await symlink("evidence.md", join(dir, "found/latest"));
  await symlink("nowhere", join(dir, "found/dangling"));
  await Bun.write(join(dir, "found/run.sh"), "#!/bin/sh\n");
  await chmod(join(dir, "found/run.sh"), 0o755);
  setRecords([ended(dir)]);
  const report = await ws(["store"], path);
  expect(rowOf(report.out, dir)[1], report.err).toBe("due");
  expect(existsSync(dir)).toBe(true);

  const stored = await ws(["store", "--apply"], path);
  expect(stored.code, stored.err).toBe(0);
  const [, verdict, commit = "", reason = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out).toBe("stored");
  expect(existsSync(dir)).toBe(false);
  expect(
    (await jj(["--ignore-working-copy", "workspace", "list"], path)).out,
  ).not.toContain("ws_done:");
  const ledger = await Bun.file(
    join(baseEnv()["AGX_STATE_DIR"] ?? "", "ws-stored.jsonl"),
  ).text();
  expect(
    ledger
      .trim()
      .split("\n")
      .map((line) => Stored.safeParse(line).data)
      .at(-1),
  ).toMatchObject({ workspace: "ws_done", commit, runs: ["finished"] });
  // The history of operations goes and then what nothing refers to: a commit that somebody dropped, never a stored one.
  const dropped = await droppedCommit(path);
  for (const args of [
    ["op", "abandon", "..@-"],
    ["util", "gc", "--expire", "now"],
  ])
    expect((await jj(args, path)).code, args.join(" ")).toBe(0);
  expect((await jj(["log", "-r", dropped], path)).code).not.toBe(0);
  const show = async (file: string) =>
    (await jj(["file", "show", "-r", commit, file], path)).out;
  expect(await show("a.txt")).toBe("edited\n");
  expect(await show("found/evidence.md")).toBe("evidence\n");

  setRecords([]);
  expect(reason).toStartWith("agx ws add done --rev ");
  const back = await ws(reason.split(" ").slice(2), path);
  expect(back.code, back.err).toBe(0);
  expect(await Bun.file(join(dir, "found/evidence.md")).text()).toBe(
    "evidence\n",
  );
  expect(await readlink(join(dir, "found/latest"))).toBe("evidence.md");
  expect(await readlink(join(dir, "found/dangling"))).toBe("nowhere");
});

test("an edit that jj did not see keeps the folder, also in a file that the commit did not change", async () => {
  const { path, dir } = await finished("unseen");
  const file = join(dir, "b.txt");
  const old =
    Temporal.Instant.from("2026-10-23T00:00:00Z").epochMilliseconds / 1000;
  await Bun.write(file, "one\n");
  await utimes(file, old, old);
  for (const args of [
    ["file", "track", "root:."],
    ["commit", "-m", "b"],
  ])
    expect((await jj(args, dir)).code, args.join(" ")).toBe(0);
  // The same size and time as before: jj takes the file for unchanged.
  await Bun.write(file, "two\n");
  await utimes(file, old, old);
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out).toBe("kept");
  expect(kept.out).toContain("bytes differ at b.txt");
  expect(await Bun.file(file).text()).toBe("two\n");
  setRecords([]);
});

test("more files do not mean more jj processes", async () => {
  const { path, dir } = await finished("few");
  expect((await ws(["add", "many"], path)).code).toBe(0);
  const many = wsDir(path, "many");
  await Promise.all(
    Array.from({ length: 40 }, async (_, i) =>
      Bun.write(join(many, `found/${i}.txt`), `${i}\n`),
    ),
  );
  const watched = join(scratch, "watched-jj");
  const log = join(watched, "calls");
  await mkdir(watched);
  await Bun.write(
    join(watched, "jj"),
    `#!/bin/sh\necho call >> '${log}'\nexec '${Bun.which("jj")}' "$@"\n`,
  );
  await chmod(join(watched, "jj"), 0o755);
  const callsFor = async (folder: string) => {
    await Bun.write(log, "");
    setRecords([ended(folder)]);
    const env = baseEnv();
    const stored = await ws(["store", "--apply"], path, {
      ...env,
      PATH: `${watched}${delimiter}${env["PATH"]}`,
    });
    expect(rowOf(stored.out, folder)[1], stored.out + stored.err).toBe(
      "stored",
    );
    return Bun.file(log).size;
  };
  const few = await callsFor(dir);
  expect(few).toBeGreaterThan(1);
  expect(await callsFor(many)).toBeLessThanOrEqual(few);
  setRecords([]);
});

/** Four finished workspaces in one repository; the listing begins with them, so batches hold one, two and one. */
async function fourFinished() {
  const { path, dir } = await finished("a");
  const dirs = [dir];
  for (const slug of ["b", "c", "d"]) {
    expect((await ws(["add", slug], path)).code).toBe(0);
    dirs.push(wsDir(path, slug));
  }
  setRecords(
    dirs.map((folder, index) => ended(folder, { id: `run-${index}` })),
  );
  return { path, dirs };
}
/** Runs store with a program of the test before the real one on PATH. */
async function storeWith(path: string, name: string, script: string) {
  const bin = join(scratch, `${name}-${crypto.randomUUID()}`);
  await mkdir(bin);
  await Bun.write(join(bin, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, name), 0o755);
  const env = baseEnv();
  return ws(["store", "--apply"], path, {
    ...env,
    PATH: `${bin}${delimiter}${env["PATH"]}`,
  });
}

test("when jj refuses a common forget, each workspace still goes by itself", async () => {
  const { path, dirs } = await fourFinished();
  const stored = await storeWith(
    path,
    "jj",
    `case "$*" in
*"workspace forget ws_"*" ws_"*|*"workspace forget ws_c"*) echo "forget refused by the test" >&2; exit 1;;
esac
exec '${Bun.which("jj")}' "$@"`,
  );
  const verdicts = dirs.map((dir) => rowOf(stored.out, dir)[1]);
  expect(verdicts, stored.out + stored.err).toStrictEqual([
    "stored",
    "stored",
    "kept",
    "stored",
  ]);
  expect(stored.out).toContain("forget refused by the test");
  expect(dirs.map((dir) => existsSync(dir))).toStrictEqual([
    false,
    false,
    true,
    false,
  ]);
  setRecords([]);
});

test("a run that starts while its folder is compared keeps it, and the others go", async () => {
  const { path, dirs } = await fourFinished();
  const [, , third = ""] = dirs;
  const now = await Bun.file(records).text();
  const running = JSON.stringify([
    ...dirs.map((folder, index) => ended(folder, { id: `run-${index}` })),
    ended(third, { id: "just-started", state: "running", ended_at: null }),
  ]);
  const later = join(scratch, "later.json");
  await Bun.write(later, running);
  // The third folder is hashed in the batch where the run starts; the records are read once more after that.
  const stored = await storeWith(
    path,
    "git",
    `case "$*" in *"--work-tree=${third} "*hash-object*) cp '${later}' '${records}';; esac
exec '${Bun.which("git")}' "$@"`,
  );
  await Bun.write(records, now);
  expect(rowOf(stored.out, third)[1], stored.out + stored.err).toBe("kept");
  expect(rowOf(stored.out, third)[3]).toContain("just-started");
  expect(existsSync(third)).toBe(true);
  expect(dirs.filter((dir) => existsSync(dir))).toStrictEqual([third]);
  setRecords([]);
});

/** What others can do to the commit of a workspace while its folder holds files that jj has not recorded. */
const REWRITES = {
  rebased: (slug: string) => [
    ["commit", "-m", "trunk moved"],
    ["bookmark", "set", "main", "-r", "@-"],
    ["rebase", "-r", `ws_${slug}@`, "-d", "main"],
  ],
  "parent-rewritten": () => [
    ["squash", "--ignore-immutable", "-m", "base again"],
  ],
  abandoned: (slug: string) => [["abandon", `ws_${slug}@`]],
};
type Rewrite = keyof typeof REWRITES;
const KINDS: Rewrite[] = ["rebased", "parent-rewritten", "abandoned"];

async function rewrittenElsewhere(kind: Rewrite, trunkFile = "trunk.txt") {
  const slug = `stale-${kind}`;
  const { path, dir } = await finished(slug);
  expect(
    (await jj(["config", "unset", "--repo", "snapshot.auto-track"], path)).code,
  ).toBe(0);
  // jj has recorded the folder as it was; one more file comes after that.
  expect((await jj(["status"], dir)).code).toBe(0);
  await Bun.write(join(dir, "found/late.md"), "late\n");
  await Bun.write(join(path, trunkFile), "trunk moved\n");
  for (const args of REWRITES[kind](slug))
    expect((await jj(args, path)).code, args.join(" ")).toBe(0);
  expect((await jj(["status"], dir)).err).toContain("working copy is stale");
  return { slug, path, dir };
}

const FOLDER_FILES = [
  ["a.txt", "edited\n"],
  ["found/evidence.md", "evidence\n"],
  ["found/late.md", "late\n"],
] as const;

test.each(KINDS)(
  "refresh leaves the files in the folder when its commit was rewritten elsewhere: %s",
  async (kind) => {
    const { slug, path, dir } = await rewrittenElsewhere(kind);
    const refreshed = await ws(["refresh", slug], path);
    expect(refreshed.code, refreshed.err).toBe(0);
    for (const [file, text] of FOLDER_FILES)
      expect(await Bun.file(join(dir, file)).text()).toBe(text);
    expect((await jj(["status"], dir)).code).toBe(0);
  },
);

test.each(KINDS)(
  "a stale workspace is stored with the files of its folder: %s",
  async (kind) => {
    const { path, dir } = await rewrittenElsewhere(kind);
    setRecords([ended(dir)]);
    const stored = await ws(["store", "--apply"], path);
    const [, verdict, commit = ""] = rowOf(stored.out, dir);
    expect(verdict, stored.out + stored.err).toBe("stored");
    for (const [file, text] of FOLDER_FILES)
      expect((await jj(["file", "show", "-r", commit, file], path)).out).toBe(
        text,
      );
    setRecords([]);
  },
);

test("a stale workspace whose changes conflict with its rewritten parent is kept, its files in the folder", async () => {
  const { path, dir } = await rewrittenElsewhere("parent-rewritten", "a.txt");
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(kept.out + kept.err).toContain("conflict with its rewritten parent");
  expect(await Bun.file(join(dir, "found/late.md")).text()).toBe("late\n");
  expect(await Bun.file(join(dir, "a.txt")).text()).toContain("edited");
  setRecords([]);
});

test("a workspace whose only change is a new file is stored with that file", async () => {
  const { path } = await finished("other");
  expect((await ws(["add", "added"], path)).code).toBe(0);
  const dir = wsDir(path, "added");
  await Bun.write(join(dir, "found/evidence.md"), "evidence\n");
  setRecords([ended(dir)]);
  const stored = await ws(["store", "--apply"], path);
  const [, verdict, commit = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out + stored.err).toBe("stored");
  expect(
    (await jj(["file", "show", "-r", commit, "found/evidence.md"], path)).out,
  ).toBe("evidence\n");
  setRecords([]);
});

test("--limit leaves the rest for the next run", async () => {
  const { path, dir } = await finished("first");
  expect((await ws(["add", "second"], path)).code).toBe(0);
  const second = wsDir(path, "second");
  setRecords([ended(dir), ended(second, { id: "other" })]);
  const some = await ws(["store", "--apply", "--limit", "1"], path);
  expect(
    new Set([rowOf(some.out, dir)[1], rowOf(some.out, second)[1]]),
    some.out,
  ).toStrictEqual(new Set(["due", "stored"]));
  expect(some.out).toContain("beyond --limit 1");
  expect(new Set([existsSync(dir), existsSync(second)])).toStrictEqual(
    new Set([false, true]),
  );
  setRecords([]);
});

test("a budget that the listing alone uses up still lets one workspace through", async () => {
  const { path, dir } = await finished("slow");
  expect((await ws(["add", "next"], path)).code).toBe(0);
  const next = wsDir(path, "next");
  setRecords([ended(dir), ended(next, { id: "other" })]);
  const slow = join(scratch, "slow-jj");
  await mkdir(slow);
  await Bun.write(
    join(slow, "jj"),
    `#!/bin/sh\ncase "$*" in *"workspace list"*) sleep 1.1;; esac\nexec '${Bun.which("jj")}' "$@"\n`,
  );
  await chmod(join(slow, "jj"), 0o755);
  const env = baseEnv();
  const some = await ws(["store", "--apply", "--budget-seconds", "1"], path, {
    ...env,
    PATH: `${slow}${delimiter}${env["PATH"]}`,
  });
  expect(
    new Set([rowOf(some.out, dir)[1], rowOf(some.out, next)[1]]),
    some.out + some.err,
  ).toStrictEqual(new Set(["due", "stored"]));
  expect(some.out).toContain("out of time; the next run takes it");
  setRecords([]);
});

test("a finished workspace without a change names a commit that stays", async () => {
  const path = await repo('trunk = "main"\n');
  setRecords([]);
  expect((await ws(["add", "idle"], path)).code).toBe(0);
  const dir = wsDir(path, "idle");
  setRecords([ended(dir)]);
  const stored = await ws(["store", "--apply"], path);
  const [, verdict, commit = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out + stored.err).toBe("stored");
  expect(existsSync(dir)).toBe(false);
  const visible = await jj(
    ["log", "--no-graph", "-r", `all() & ${commit}`, "-T", "commit_id"],
    path,
  );
  expect(visible.out).toBe(commit);
  setRecords([]);
});

test("an ignored file that nobody declared regenerable keeps the folder and is named", async () => {
  const { path, dir } = await finished("secret");
  await Bun.write(join(dir, "state/only.key"), "the only copy\n");
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out).toBe("kept");
  expect(kept.out).toContain(
    "ignored content: 1 files (state/only.key (14 bytes))",
  );
  expect(await Bun.file(join(dir, "state/only.key")).text()).toBe(
    "the only copy\n",
  );
  setRecords([]);
});

test("a file that jj does not take keeps the folder and is named", async () => {
  const { path, dir } = await finished("large");
  await Bun.write(join(dir, "found/large.bin"), "x".repeat(5_000));
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out).toBe("kept");
  expect(kept.out).toContain("found/large.bin");
  expect(await Bun.file(join(dir, "found/large.bin")).text()).toHaveLength(
    5_000,
  );
  setRecords([]);
});

test.each([
  { state: "going", over: { state: "running" }, reason: "live or continuing" },
  {
    state: "over for an hour",
    over: { ended_at: hoursAgo(1) },
    reason: "less than 24 h ago",
  },
  {
    state: "over without a recorded end",
    over: { state: "orphaned", ended_at: null },
    reason: "its end is not recorded",
  },
])("a run that is $state keeps its folder", async ({ over, reason }) => {
  const { path, dir } = await finished("early");
  setRecords([ended(dir, over)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[3], kept.out).toContain(reason);
  expect(existsSync(join(dir, "found/evidence.md"))).toBe(true);
  setRecords([]);
});

test("--judged-only leaves an unjudged run its folder until somebody judges it", async () => {
  const { path, dir } = await finished("read-first");
  setRecords([ended(dir)]);
  const args = ["store", "--apply", "--judged-only"];
  const waiting = await ws(args, path);
  expect(rowOf(waiting.out, dir)[3], waiting.out).toBe(
    "run finished is unjudged",
  );
  expect(existsSync(dir)).toBe(true);
  setRecords([ended(dir, { judgment: { decision: "accept" } })]);
  const judged = await ws(args, path);
  expect(rowOf(judged.out, dir)[1], judged.out).toBe("stored");
  setRecords([]);
});

test("a folder without a run stays", async () => {
  const { path, dir } = await finished("alone");
  const alone = await ws(["store", "--apply"], path);
  expect(rowOf(alone.out, dir)[3], alone.out).toBe(
    "no run is recorded here, and it changed less than 7 days ago",
  );
  expect(existsSync(dir)).toBe(true);
});

test("a folder declared in [ws].keep stays", async () => {
  const { path, dir } = await finished("mine", 'keep = ["ws_mine"]\n');
  setRecords([ended(dir)]);
  const declared = await ws(["store", "--apply"], path);
  expect(rowOf(declared.out, dir)[3], declared.out).toBe(
    "declared in [ws].keep",
  );
  expect(existsSync(dir)).toBe(true);
  setRecords([]);
});

/** A workspace that no run used, as it is long after jj last wrote its commit. */
async function unused(slug: string) {
  const { path, dir } = await finished(slug);
  const long = "2026-10-01T00:00:00Z";
  expect((await jj(["file", "track", "root:."], dir)).code).toBe(0);
  const dated = await jj(
    [
      "--config",
      `debug.commit-timestamp="${long}"`,
      "describe",
      "-m",
      "old work",
    ],
    dir,
  );
  expect(dated.code, dated.err).toBe(0);
  const checkout = join(dir, ".jj/working_copy/checkout");
  const seconds = Temporal.Instant.from(long).epochMilliseconds / 1000;
  await utimes(checkout, seconds, seconds);
  return { path, dir };
}

test("a workspace that no run used is stored when nothing changed in it for a week", async () => {
  const { path, dir } = await unused("by-hand");
  const stored = await ws(["store", "--apply"], path);
  const [, verdict, commit = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out + stored.err).toBe("stored");
  expect(existsSync(dir)).toBe(false);
  expect(
    (await jj(["file", "show", "-r", commit, "found/evidence.md"], path)).out,
  ).toBe("evidence\n");
});

test("an edit that jj had not seen keeps a workspace that no run used", async () => {
  const { path, dir } = await unused("still-mine");
  await Bun.write(join(dir, "a.txt"), "edited just now\n");
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out).toBe("kept");
  expect(rowOf(kept.out, dir)[3]).toContain("an edit that jj had not seen");
  expect(await Bun.file(join(dir, "a.txt")).text()).toBe("edited just now\n");
});

test("the record of a workspace whose folder is gone goes, and its commit stays", async () => {
  const { path, dir } = await finished("vanished");
  setRecords([ended(dir)]);
  expect((await jj(["file", "track", "root:."], dir)).code).toBe(0);
  expect((await jj(["describe", "-m", "work"], dir)).code).toBe(0);
  await rename(dir, join(dirname(path), "elsewhere"));
  const stored = await ws(["store", "--apply"], path);
  const [, verdict, commit = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out + stored.err).toBe("stored");
  expect((await jj(["workspace", "list"], path)).out).not.toContain(
    "ws_vanished:",
  );
  expect(
    (await jj(["file", "show", "-r", commit, "found/evidence.md"], path)).out,
  ).toBe("evidence\n");
  setRecords([]);
});

test("a record stays while the place of its folder is missing too", async () => {
  const { path, dir } = await finished("unmounted");
  setRecords([ended(dir)]);
  await rename(dirname(dir), join(dirname(path), "elsewhere.ws"));
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out + kept.err).toBe("kept");
  expect(rowOf(kept.out, dir)[3]).toContain("a disk may not be mounted");
  expect((await jj(["workspace", "list"], path)).out).toContain(
    "ws_unmounted:",
  );
  setRecords([]);
});

test("a workspace that somebody put outside the workspace root stays, also when its run is long over", async () => {
  const { path } = await finished("inside");
  const dir = join(dirname(path), "by-hand");
  expect(
    (
      await jj(
        ["workspace", "add", "--name", "by-hand", "-r", "main", dir],
        path,
      )
    ).code,
  ).toBe(0);
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out + kept.err).toBe("kept");
  expect(rowOf(kept.out, dir)[3]).toContain("where agx makes workspaces");
  expect(existsSync(join(dir, "a.txt"))).toBe(true);
  setRecords([]);
});

test("a folder that belongs to another repository is not touched", async () => {
  const { path, dir } = await finished("replaced");
  setRecords([ended(dir)]);
  await rename(dir, join(dirname(path), "aside"));
  expect((await jj(["git", "init", dir], path)).code).toBe(0);
  await Bun.write(join(dir, "a.txt"), "theirs\n");
  const operation = async () =>
    (
      await jj(
        [
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        ],
        dir,
      )
    ).out;
  const before = await operation();
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out + kept.err).toBe("kept");
  expect(rowOf(kept.out, dir)[3]).toContain("foreign");
  expect(await operation()).toBe(before);
  setRecords([]);
});

test("a file that .gitignore names but the commit tracks does not keep the folder", async () => {
  const { path, dir } = await finished("tracked-ignored");
  await Bun.write(join(dir, "kept.key"), "first\n");
  expect(
    (await jj(["file", "track", "--include-ignored", "root:kept.key"], dir))
      .code,
  ).toBe(0);
  // jj file track only marks it; this puts it into the commit.
  expect((await jj(["status"], dir)).code).toBe(0);
  await Bun.write(join(dir, "kept.key"), "edited later\n");
  setRecords([ended(dir)]);
  const stored = await ws(["store", "--apply"], path);
  const [, verdict, commit = ""] = rowOf(stored.out, dir);
  expect(verdict, stored.out + stored.err).toBe("stored");
  expect((await jj(["file", "show", "-r", commit, "kept.key"], path)).out).toBe(
    "edited later\n",
  );
  setRecords([]);
});

test("Python's compiled files go with the folder; anything else beside them, or a .pyc elsewhere, keeps it", async () => {
  const { path, dir } = await finished("python");
  await Bun.write(join(dir, ".gitignore"), "__pycache__/\n*.pyc\n");
  await Bun.write(join(dir, "a/b/__pycache__/m.cpython-313.pyc"), "compiled\n");
  const others = ["a/b/__pycache__/notes.json", "dist/only.pyc"];
  for (const other of others) await Bun.write(join(dir, other), "only copy\n");
  setRecords([ended(dir)]);
  const kept = await ws(["store", "--apply"], path);
  expect(rowOf(kept.out, dir)[1], kept.out).toBe("kept");
  expect(kept.out).toContain("ignored content: 2 files");
  for (const other of others) {
    expect(kept.out).toContain(other);
    expect(await Bun.file(join(dir, other)).text()).toBe("only copy\n");
    await Bun.file(join(dir, other)).delete();
  }
  const stored = await ws(["store", "--apply"], path);
  expect(rowOf(stored.out, dir)[1], stored.out).toBe("stored");
  setRecords([]);
});

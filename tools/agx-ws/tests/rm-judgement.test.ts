// What `agx ws rm` refuses and what it takes, on real jj repositories.
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import {
  baseEnv,
  jj,
  recFor,
  records,
  repo,
  run,
  scratch,
  setRecords,
  shim,
  ws,
  wsDir,
} from "#tests/workspace-fixture.ts";

/** Commits what `path` holds and moves trunk onto it. */
async function land(path: string, message: string) {
  expect((await jj(["commit", "-m", message], path)).code).toBe(0);
  expect((await jj(["bookmark", "set", "main", "-r", "@-"], path)).code).toBe(
    0,
  );
}
async function added(path: string, slug: string) {
  setRecords([]);
  const done = await ws(["add", slug], path);
  expect(done.code, done.err).toBe(0);
  return wsDir(path, slug);
}
const commitOf = async (dir: string) =>
  (
    await jj(["log", "--no-graph", "-r", "@", "-T", "commit_id"], dir)
  ).out.trim();
async function refused(path: string, slug: string, reason: string) {
  const done = await ws(["rm", slug], path);
  return {
    failed: done.code !== 0,
    named: done.err.includes(reason) ? reason : done.err,
    kept: existsSync(wsDir(path, slug)),
  };
}
async function removed(path: string, slug: string) {
  const done = await ws(["rm", slug], path);
  return {
    code: done.code,
    err: done.code === 0 ? "" : done.err,
    kept: existsSync(wsDir(path, slug)),
  };
}
const GONE = { code: 0, err: "", kept: false };
const keptFor = (reason: string) => ({
  failed: true,
  named: reason,
  kept: true,
});
const rejected = (dir: string) => ({
  ...recFor(dir),
  judgment: { decision: "reject" },
});

describe("ws rm: what counts as landed", () => {
  test("a rejected run does not discard work; a result copied to its run directory is not work", async () => {
    const path = await repo('trunk = "main"\n');
    const copy = await added(path, "reject-copy");
    const other = await added(path, "reject-other");
    // jj records no new file by itself here, so the results stay untracked.
    await jj(
      ["config", "set", "--repo", "snapshot.auto-track", "none()"],
      path,
    );
    for (const dir of [copy, other])
      await Bun.write(join(dir, "worker.result.md"), "measurement");
    const copied = join(
      baseEnv()["AGX_STATE_DIR"]!,
      "runs/reject-copy/results/worker.result.md",
    );
    await Bun.write(copied, "measurement");
    setRecords([
      { ...rejected(copy), id: "reject-copy" },
      { ...rejected(other), id: "reject-other" },
    ]);
    expect(
      await refused(path, "reject-other", "untracked content"),
    ).toStrictEqual(keptFor("untracked content"));
    expect(await removed(path, "reject-copy")).toStrictEqual(GONE);
    expect(await Bun.file(copied).text()).toBe("measurement");
    setRecords([]);
  });

  test("compares saved content at percent and quoted tracked paths", async () => {
    const path = await repo('trunk = "main"\n');
    const first = ".dx/verdicts/20261019_x%2Emd.jsonl";
    const names = [first, 'space and "quote".txt'];
    for (const name of names) await Bun.write(join(path, name), "a\nb\n");
    await land(path, "literal path base");
    const dir = await added(path, "literal-paths");
    for (const name of names) await Bun.write(join(dir, name), "a\nB\n");
    await jj(["status"], dir);
    expect(
      (await jj(["bookmark", "set", "main", "-r", await commitOf(dir)], path))
        .code,
    ).toBe(0);
    await Bun.write(join(dir, first), "a\nD\n");
    expect(
      await refused(path, "literal-paths", `bytes differ at ${first}`),
    ).toStrictEqual(keptFor(`bytes differ at ${first}`));
    await Bun.write(join(dir, first), "a\nB\n");
    expect(await removed(path, "literal-paths")).toStrictEqual(GONE);
  });

  for (const integration of ["squash", "rebase", "continuation"]) {
    test(`takes an accepted ${integration} and refuses a later disk edit`, async () => {
      const path = await repo('trunk = "main"\n');
      const dir = await added(path, "integrated");
      const changed = "trailing space ";
      const files = [" leading space.txt", changed, "日本語 [draft].txt"];
      for (const file of files) await Bun.write(join(dir, file), "accepted\n");
      const end = await commitOf(dir);
      let moved;
      if (integration === "squash") {
        await jj(["squash", "--from", end, "--into", "@"], path);
        await jj(["bookmark", "set", "main", "-r", "@"], path);
        await jj(["workspace", "update-stale"], dir);
        moved = await jj(["new", "main"], dir);
      } else {
        for (const file of files)
          await Bun.write(join(path, file), "accepted\n");
        await land(path, "independent integrated copy");
        moved =
          integration === "rebase"
            ? await jj(["rebase", "-s", "@", "-d", "main"], dir)
            : await jj(["new", "main"], dir);
      }
      expect(moved.code, moved.err).toBe(0);
      const accept = { decision: "accept" };
      setRecords([
        { ...recFor(dir), id: "old", judgment: accept, end_commit: end },
        { ...recFor(dir), id: "next", continues: "old", judgment: accept },
      ]);
      await Bun.write(join(dir, changed), "still unlanded\n");
      expect(
        await refused(path, "integrated", `bytes differ at ${changed}`),
      ).toStrictEqual(keptFor(`bytes differ at ${changed}`));
      await Bun.write(join(dir, changed), "accepted\n");
      await jj(["status"], dir);
      expect(await removed(path, "integrated")).toStrictEqual(GONE);
      setRecords([]);
    });
  }

  test("does not abandon an immutable workspace commit", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "immutable");
    const heads = async (value: string) =>
      jj(
        [
          "config",
          "set",
          "--repo",
          'revset-aliases."immutable_heads()"',
          value,
        ],
        path,
      );
    await heads("root()");
    expect((await jj(["edit", "main"], dir)).code).toBe(0);
    const tip = await commitOf(dir);
    await heads(`builtin_immutable_heads() | ${tip}`);
    expect(await removed(path, "immutable")).toStrictEqual(GONE);
    const all = await jj(
      ["log", "--no-graph", "-r", "all()", "-T", 'commit_id ++ "\\n"'],
      path,
    );
    expect(all.out).toContain(tip);
  });

  test("equal bytes in a non-ancestor, without run evidence of landing, stay unlanded", async () => {
    const path = await repo('trunk = "main"\n');
    await Bun.write(join(path, "a.txt"), "a\nb\nc\nd\ne\nf\ng\n");
    await land(path, "multiline base");
    const copy = await added(path, "squash-copy");
    await Bun.write(join(copy, "a.txt"), "a\nB\nc\nd\ne\nf\ng\n");
    await Bun.write(join(copy, "shared-new.txt"), "same new file\n");
    await jj(["status"], copy);
    await Bun.write(join(path, "a.txt"), "a\nB\nc\nd\ne\nf\nG\n");
    await Bun.write(join(path, "shared-new.txt"), "same new file\n");
    await land(path, "integrated plus other work");
    setRecords([recFor(copy)]);
    expect(await refused(path, "squash-copy", "unlanded")).toStrictEqual(
      keptFor("unlanded"),
    );
    setRecords([]);
  });

  test("consumed changesets are evidence of a release; an unreleased note is not", async () => {
    const path = await repo('trunk = "main"\n');
    const changelog = "tools/example/CHANGELOG.md";
    const manifest = "tools/example/package.json";
    await Bun.write(
      join(path, manifest),
      '{"name":"example","version":"0.1.0"}\n',
    );
    await Bun.write(
      join(path, changelog),
      "# Changelog\n\n## 0.1.0\n\n- Initial\n",
    );
    await land(path, "tool base");
    const dir = await added(path, "release-copy");
    const note = "tools/example/.changes/released.md";
    const released = "---\nbump: patch\n---\n\nReleased feature\n";
    await Bun.write(join(dir, note), released);
    await Bun.write(join(dir, "feature.txt"), "released work\n");
    await Bun.write(
      join(dir, manifest),
      '{"name":"renamed","version":"0.1.0"}\n',
    );
    await Bun.write(
      join(dir, changelog),
      "# Changelog\n\n## 0.1.0\n\n- Initial, corrected\n",
    );
    await Bun.write(join(path, "feature.txt"), "released work\n");
    await Bun.write(
      join(path, manifest),
      '{"name":"renamed","version":"0.1.1"}\n',
    );
    await Bun.write(
      join(path, changelog),
      "# Changelog\n\n## 0.1.1\n\n- Released feature\n\n## 0.1.0\n\n- Initial, corrected\n",
    );
    await land(path, "squashed release copy");
    setRecords([recFor(dir)]);
    await Bun.write(
      join(dir, note),
      "---\nbump: patch\n---\n\nNever released\n",
    );
    await jj(["status"], dir);
    expect(await refused(path, "release-copy", "unlanded")).toStrictEqual(
      keptFor("unlanded"),
    );
    await Bun.write(join(dir, note), released);
    await jj(["status"], dir);
    // With its directory gone, rm compares the commit and counts the consumed note as landed.
    rmSync(dir, { recursive: true });
    const done = await ws(["rm", "release-copy"], path);
    expect(done.code, done.err).toBe(0);
    setRecords([]);
  });
});

describe("ws rm: what keeps a workspace", () => {
  test("a narrowed sparse checkout, which rm does not widen", async () => {
    const path = await repo('trunk = "main"\n');
    await Bun.write(join(path, "b.txt"), "tracked too\n");
    await land(path, "second tracked file");
    const dir = await added(path, "narrow");
    await jj(["sparse", "set", "--clear", "--add", "a.txt"], dir);
    expect(
      await refused(path, "narrow", "sparse or missing tracked file:"),
    ).toStrictEqual(keptFor("sparse or missing tracked file:"));
    expect((await jj(["sparse", "list"], dir)).out.trim()).toBe("a.txt");
  });

  test("an untracked file whose content trunk does not hold, also after a rejection", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "results");
    await jj(
      ["config", "set", "--repo", "snapshot.auto-track", "none()"],
      path,
    );
    await Bun.write(
      join(dir, "outcome/copy.txt"),
      await Bun.file(join(path, "agx.toml")).text(),
    );
    await Bun.write(join(dir, "outcome/only-here.txt"), "only here\n");
    setRecords([rejected(dir)]);
    expect(
      await refused(
        path,
        "results",
        "untracked content: 1 files (outcome/only-here.txt)",
      ),
    ).toStrictEqual(
      keptFor("untracked content: 1 files (outcome/only-here.txt)"),
    );
    rmSync(join(dir, "outcome/only-here.txt"));
    expect(await removed(path, "results")).toStrictEqual(GONE);
    setRecords([]);
  });

  test("a git repository inside it", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "nested-git");
    const nested = join(dir, "nested");
    await mkdir(nested);
    expect((await run(["git", "init", "-q"], nested)).code).toBe(0);
    await Bun.write(join(nested, "only-copy.txt"), "keep\n");
    expect(await refused(path, "nested-git", "nested/")).toStrictEqual(
      keptFor("nested/"),
    );
  });

  test("the newest run being unjudged, whatever order the records are in", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "latest");
    const old = {
      id: "old",
      state: "ended",
      workspace: dir,
      judgment: { decision: "reject" },
      started_at: "2026-10-22T00:00:00Z",
    };
    const fresh = {
      id: "new",
      state: "ended",
      cwd: join(dir, "nested"),
      judgment: null,
      started_at: "2026-10-23T00:00:00Z",
    };
    for (const rows of [
      [old, fresh],
      [fresh, old],
      [old, { ...fresh, cwd: "/elsewhere", continues: "old" }],
    ]) {
      setRecords(rows);
      expect(
        await refused(path, "latest", "run new is unjudged"),
      ).toStrictEqual(keptFor("run new is unjudged"));
    }
    setRecords([fresh, { ...old, started_at: "2026-10-24T00:00:00Z" }]);
    expect(await removed(path, "latest")).toStrictEqual(GONE);
    setRecords([]);
  });

  test("an unpushed commit, also when the directory is gone", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "gone");
    await Bun.write(join(dir, "a.txt"), "only in this commit\n");
    await jj(["status"], dir);
    rmSync(dir, { recursive: true });
    const done = await ws(["rm", "gone"], path);
    expect(done.code, done.out + done.err).not.toBe(0);
    expect((await jj(["workspace", "list"], path)).out).toContain("ws_gone");
  });

  test("a trunk of root(), against which nothing can be judged", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "rootless");
    await Bun.write(
      join(path, "agx.toml"),
      'schema = 1\n[ws]\ntrunk = "root()"\n',
    );
    await land(path, "explicit root trunk");
    expect(await refused(path, "rootless", "root")).toStrictEqual(
      keptFor("root"),
    );
  });

  test("an agx that cannot list runs", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "no-records");
    shim("agx", "echo broken >&2; exit 3");
    const done = await ws(["rm", "no-records"], path);
    shim("agx", `cat "${records}"`);
    expect(done.code).not.toBe(0);
    expect(existsSync(dir)).toBe(true);
  });
});

describe("ws store: what an interrupted landing left behind", () => {
  test("a checkout of agx land stays", async () => {
    const path = await repo('trunk = "main"\n');
    setRecords([]);
    const state = join(scratch, "home/state/agx/land/interrupted");
    const dir = join(state, "workspace");
    await mkdir(state, { recursive: true });
    expect(
      (
        await jj(
          ["workspace", "add", "--name", "lander", "-r", "main", dir],
          path,
        )
      ).code,
    ).toBe(0);
    await Bun.write(join(dir, "temporary.txt"), "land staging residue\n");
    const done = await ws(["store", "--apply"], path);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("a checkout of agx land");
    expect(await Bun.file(join(dir, "temporary.txt")).exists()).toBe(true);
  });
});

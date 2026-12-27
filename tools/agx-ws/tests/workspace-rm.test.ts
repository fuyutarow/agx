// `agx ws rm`. Split from workspace.test.ts so that the gate runs the parts side by side.
import { jsonOf, z } from "@agx/shared/zod.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { chmod, mkdir, rename, unlink, symlink } from "node:fs/promises";
import {
  scratch,
  bin,
  baseEnv,
  ws,
  jj,
  seq,
  run,
  records,
  setRecords,
  shim,
  repo,
  wsDir,
  symlinkTargets,
} from "#tests/workspace-fixture.ts";

async function added(path: string, slug: string): Promise<string> {
  setRecords([]);
  const done = await ws(["add", slug], path);
  expect(done.code, done.err).toBe(0);
  return wsDir(path, slug);
}
/** Removes the workspace: its folder and its record are gone, and the commit that rm names is there. */
async function gone(path: string, slug: string, env = baseEnv()) {
  const done = await ws(["rm", slug], path, env);
  expect(done.code, done.err).toBe(0);
  expect(existsSync(wsDir(path, slug))).toBe(false);
  expect((await jj(["workspace", "list"], path)).out).not.toContain(
    `ws_${slug}:`,
  );
  const [word, dir, commit = ""] = done.out.trim().split("\t");
  expect([word, dir]).toStrictEqual(["removed", wsDir(path, slug)]);
  expect(commit).toMatch(/^[0-9a-f]{40}$/u);
  return { commit, err: done.err };
}
/** What rm answers and leaves when it should refuse for the reason. */
async function kept(
  path: string,
  slug: string,
  reason: string,
  env = baseEnv(),
) {
  const done = await ws(["rm", slug], path, env);
  return {
    code: done.code,
    there: existsSync(wsDir(path, slug)),
    reason: done.err.includes(reason) ? reason : done.err,
  };
}
const refusal = (reason: string) => ({ code: 1, there: true, reason });

describe("agx ws rm", () => {
  test("removes only the removed workspace's tracked and trusted mise entries", async () => {
    const path = await repo(
      'trunk = "main"\nready = ["mise trust -q mise.toml"]\n',
    );
    await Bun.write(join(path, "mise.toml"), '[env]\nWS_FIXTURE = "yes"\n');
    expect(
      (await jj(["commit", "-m", "mise workspace fixture"], path)).code,
    ).toBe(0);
    expect((await jj(["bookmark", "set", "main", "-r", "@"], path)).code).toBe(
      0,
    );
    const env = baseEnv({
      MISE_STATE_DIR: join(scratch, `mise-state-untrack-${++seq.n}`),
    });
    expect((await ws(["add", "removed"], path, env)).code).toBe(0);
    expect((await ws(["add", "live"], path, env)).code).toBe(0);

    const removedDir = wsDir(path, "removed");
    const liveDir = wsDir(path, "live");
    const trackedDir = join(env["MISE_STATE_DIR"] ?? "", "tracked-configs");
    const trustedDir = join(env["MISE_STATE_DIR"] ?? "", "trusted-configs");
    const trackedTargets = (): string[] => symlinkTargets(trackedDir);
    const trustedTargets = (): string[] => symlinkTargets(trustedDir);
    const removedConfig = join(removedDir, "mise.toml");
    const liveConfig = join(liveDir, "mise.toml");
    expect(trackedTargets()).toContain(removedConfig);
    expect(trackedTargets()).toContain(liveConfig);
    expect(trustedTargets()).toContain(removedConfig);
    expect(trustedTargets()).toContain(liveConfig);

    const result = await ws(["rm", "removed"], path, env);
    expect(result.code, result.err).toBe(0);
    expect(trackedTargets()).not.toContain(removedConfig);
    expect(trustedTargets()).not.toContain(removedConfig);
    expect(trackedTargets()).toContain(liveConfig);
    expect(trustedTargets()).toContain(liveConfig);
  });

  test("removes matching mise links when mise is absent from PATH", async () => {
    const path = await repo(
      'trunk = "main"\nready = ["mise trust -q mise.toml"]\n',
    );
    await Bun.write(join(path, "mise.toml"), '[env]\nWS_FIXTURE = "yes"\n');
    expect(
      (await jj(["commit", "-m", "mise no-command fixture"], path)).code,
    ).toBe(0);
    expect((await jj(["bookmark", "set", "main", "-r", "@"], path)).code).toBe(
      0,
    );
    const env = baseEnv({
      MISE_STATE_DIR: join(scratch, `mise-state-no-command-${++seq.n}`),
    });
    expect((await ws(["add", "no-command"], path, env)).code).toBe(0);

    const misePath = Bun.which("mise");
    expect(misePath).not.toBeNull();
    const noMiseBin = join(scratch, `no-mise-bin-${seq.n}`);
    mkdirSync(noMiseBin);
    for (const command of ["bun", "jj", "rip"]) {
      const resolved = Bun.which(command, { PATH: env["PATH"] ?? "" });
      expect(resolved).not.toBeNull();
      await symlink(realpathSync(resolved ?? ""), join(noMiseBin, command));
    }
    const withoutMise = [
      noMiseBin,
      ...(env["PATH"] ?? "")
        .split(delimiter)
        .filter((directory) => !existsSync(join(directory, "mise"))),
    ].join(delimiter);
    const dir = wsDir(path, "no-command");
    const config = join(dir, "mise.toml");
    const state = env["MISE_STATE_DIR"] ?? "";
    const removed = await ws(["rm", "no-command"], path, {
      ...env,
      PATH: withoutMise,
    });
    expect(removed.code, removed.err).toBe(0);
    expect(removed.err).toContain("mise command cleanup skipped");
    expect(symlinkTargets(join(state, "tracked-configs"))).not.toContain(
      config,
    );
    expect(symlinkTargets(join(state, "trusted-configs"))).not.toContain(
      config,
    );
  });

  test("whatever the folder holds is in the commit that rm names, and comes back from it", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "work");
    await Bun.write(join(dir, "committed.txt"), "one\n");
    expect((await jj(["commit", "-m", "an unpushed change"], dir)).code).toBe(
      0,
    );
    await Bun.write(join(dir, "a.txt"), "edited\n");
    await Bun.write(join(dir, "sub/new.txt"), "new\n");
    await symlink("a.txt", join(dir, "link"));
    const { commit } = await gone(path, "work");
    const back = await ws(["add", "again", "--rev", commit], path);
    expect(back.code, back.err).toBe(0);
    const again = wsDir(path, "again");
    expect(
      await Promise.all(
        ["committed.txt", "a.txt", "sub/new.txt", "link"].map(async (name) =>
          Bun.file(join(again, name)).text(),
        ),
      ),
    ).toStrictEqual(["one\n", "edited\n", "new\n", "edited\n"]);
    const parents = await jj(
      ["log", "--no-graph", "-r", `::${commit}`, "-T", "description"],
      path,
    );
    expect(parents.out).toContain("an unpushed change");
  });

  test("a workspace without a change of its own names the commit that it stood on", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "clean");
    const main = await jj(
      ["log", "--no-graph", "-r", "main", "-T", "commit_id"],
      path,
    );
    expect((await gone(path, "clean")).commit).toBe(main.out.trim());
  });

  test("the folder goes to the graveyard, with the ignored files that rm names", async () => {
    const path = await repo('trunk = "main"\n');
    await Bun.write(join(path, ".gitignore"), "*.key\n");
    expect((await jj(["commit", "-m", "ignore keys"], path)).code).toBe(0);
    expect((await jj(["bookmark", "set", "main", "-r", "@-"], path)).code).toBe(
      0,
    );
    const dir = await added(path, "keyed");
    await Bun.write(join(dir, "only.key"), "secret\n");
    const { err } = await gone(path, "keyed");
    expect(err).toContain(
      "takes 1 ignored files along, which its commit does not hold: only.key (7 bytes)",
    );
    const line = /^ws: buried (".*") at (".*")$/mu.exec(err);
    expect(line?.[1]).toBe(JSON.stringify(dir));
    const buried = jsonOf(z.string()).safeParse(line?.[2]);
    expect(await Bun.file(join(buried.data ?? "", "only.key")).text()).toBe(
      "secret\n",
    );
  });

  test("a file that only the person's own Git settings ignore is named like any ignored one", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "editor");
    await Bun.write(join(dir, ".DS_Store"), "made by a Mac\n");
    const settings = join(scratch, "config/git/ignore");
    await Bun.write(settings, "**/.DS_Store\n");
    const { err } = await gone(path, "editor");
    await unlink(settings);
    expect(err).toContain("takes 1 ignored files along");
    expect(err).toContain(".DS_Store (14 bytes)");
  });

  test("the record of a missing folder goes, and what jj had seen stays in the commit", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "missing");
    await added(path, "neighbor");
    await Bun.write(join(dir, "a.txt"), "only in this commit\n");
    expect((await jj(["status"], dir)).code).toBe(0);
    rmSync(dir, { recursive: true });
    const { commit } = await gone(path, "missing");
    const shown = await jj(["file", "show", "-r", commit, "a.txt"], path);
    expect(shown.out).toBe("only in this commit\n");
    expect(existsSync(wsDir(path, "neighbor"))).toBe(true);
  });

  test("a rip that fails leaves the workspace removed and says so", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "unburied");
    const wrapper = join(scratch, "failing-rip");
    await mkdir(wrapper);
    await Bun.write(
      join(wrapper, "rip"),
      "#!/bin/sh\necho injected cleanup failure >&2\nexit 1\n",
    );
    await chmod(join(wrapper, "rip"), 0o755);
    const { err } = await gone(
      path,
      "unburied",
      baseEnv({ PATH: `${wrapper}:${bin}:${process.env["PATH"]}` }),
    );
    expect(err).toContain("could not be buried");
  });
});

describe("agx ws rm: a folder that jj cannot read becomes a commit too", () => {
  type Damage = (path: string, dir: string) => Promise<unknown>;
  const damages: [string, Damage][] = [
    [
      "its checkout pointer is gone",
      async (_path, dir) => unlink(join(dir, ".jj/working_copy/checkout")),
    ],
    [
      "its checkout pointer is damaged",
      async (_path, dir) =>
        Bun.write(join(dir, ".jj/working_copy/checkout"), "\u0001damaged"),
    ],
    [
      "jj was told to forget it",
      async (path) => jj(["workspace", "forget", "ws_broken"], path),
    ],
    [
      "it has no .jj at all",
      async (_path, dir) => rename(join(dir, ".jj"), join(scratch, "lost-jj")),
    ],
  ];
  test.each(damages)("%s", async (_name, damage) => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "broken");
    await Bun.write(join(dir, "a.txt"), "only on this disk\n");
    await Bun.write(join(dir, "sub/new.txt"), "new\n");
    await damage(path, dir);
    const { commit } = await gone(path, "broken");
    const held = await Promise.all(
      ["a.txt", "sub/new.txt"].map(
        async (name) =>
          (await jj(["file", "show", "-r", commit, name], path)).out,
      ),
    );
    expect(held).toStrictEqual(["only on this disk\n", "new\n"]);
    const parent = await jj(
      ["log", "--no-graph", "-r", `${commit}-`, "-T", "commit_id"],
      path,
    );
    const main = await jj(
      ["log", "--no-graph", "-r", "main", "-T", "commit_id"],
      path,
    );
    expect(parent.out).toBe(main.out);
    // Neither jj nor Git still holds the name or the place.
    await added(path, "broken");
  });

  test("a commit that cannot be checked out any more gives way to trunk", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "lost-object");
    await Bun.write(join(dir, "a.txt"), "committed\n");
    expect((await jj(["commit", "-m", "lost"], dir)).code).toBe(0);
    await Bun.write(join(dir, "a.txt"), "only on this disk\n");
    await unlink(join(dir, ".jj/working_copy/checkout"));
    const wrapper = join(scratch, "unreadable-commit");
    await mkdir(wrapper);
    await Bun.write(
      join(wrapper, "jj"),
      `#!/bin/sh
case "$*" in
  *"workspace add"*"trunk()"*) ;;
  *"workspace add"*) echo "injected: object not found" >&2; exit 1 ;;
esac
exec "${Bun.which("jj")}" "$@"
`,
    );
    await chmod(join(wrapper, "jj"), 0o755);
    const { commit } = await gone(
      path,
      "lost-object",
      baseEnv({ PATH: `${wrapper}:${bin}:${process.env["PATH"]}` }),
    );
    expect((await jj(["file", "show", "-r", commit, "a.txt"], path)).out).toBe(
      "only on this disk\n",
    );
  });

  test("one that a run needs is not touched", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "broken-live");
    await unlink(join(dir, ".jj/working_copy/checkout"));
    setRecords([{ id: "going", state: "running", workspace: dir }]);
    expect(
      await kept(path, "broken-live", "live or continuing run going"),
    ).toStrictEqual(refusal("live or continuing run going"));
    // Not even its record was replaced.
    expect(existsSync(join(dir, ".jj/working_copy/checkout"))).toBe(false);
    setRecords([]);
  });
});

describe("agx ws rm: what keeps a workspace", () => {
  test.each([
    ["is going", "running", null, "live or continuing run latest"],
    ["has just ended unjudged", "ended", null, "run latest is unjudged"],
  ])("a run that %s", async (_name, state, judgment, reason) => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "used");
    const ended_at = Temporal.Now.instant().toString();
    setRecords([
      {
        id: "latest",
        state,
        workspace: dir,
        outcome: "ok",
        judgment,
        ended_at,
      },
    ]);
    expect(await kept(path, "used", reason)).toStrictEqual(refusal(reason));
    setRecords([]);
  });

  test.each([
    ["a judged one", { decision: "reject" }, () => Temporal.Now.instant()],
    [
      "one that nobody judged in a day",
      null,
      () => Temporal.Now.instant().subtract({ hours: 25 }),
    ],
  ])("but not %s", async (_name, judgment, ended) => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "over");
    const ended_at = ended().toString();
    setRecords([
      { id: "latest", state: "ended", workspace: dir, judgment, ended_at },
    ]);
    expect((await gone(path, "over")).commit).not.toBe("");
    setRecords([]);
  });

  test("the newest run decides, whatever order the records are in", async () => {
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
      expect(await kept(path, "latest", "run new is unjudged")).toStrictEqual(
        refusal("run new is unjudged"),
      );
    }
    setRecords([fresh, { ...old, started_at: "2026-10-24T00:00:00Z" }]);
    await gone(path, "latest");
    setRecords([]);
  });

  test("a process that works in it", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "busy");
    const child = Bun.spawn(["sleep", "120"], {
      cwd: dir,
      timeout: 120_000,
    });
    const done = await ws(["rm", "busy"], path);
    child.kill();
    await child.exited;
    // Only Linux tells where a process works.
    const linux = process.platform === "linux";
    expect(done.err.includes("processes are working inside")).toBe(linux);
    expect(existsSync(dir)).toBe(linux);
  });

  test("a Git repository in it, whose history no commit would hold", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "nested-git");
    const nested = join(dir, "nested");
    await mkdir(nested);
    expect((await run(["git", "init", "-q"], nested)).code).toBe(0);
    await Bun.write(join(nested, "only-copy.txt"), "keep\n");
    expect(await kept(path, "nested-git", "nested/")).toStrictEqual(
      refusal("nested/"),
    );
  });

  test("a clone of another repository in its place", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = wsDir(path, "clone");
    await mkdir(dir, { recursive: true });
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    expect(await kept(path, "clone", "foreign")).toStrictEqual(
      refusal("foreign"),
    );
  });

  test("a narrowed sparse checkout, which rm does not widen", async () => {
    const path = await repo('trunk = "main"\n');
    const dir = await added(path, "narrow");
    await jj(["sparse", "set", "--clear", "--add", "a.txt"], dir);
    expect(
      await kept(path, "narrow", "sparse or missing tracked file:"),
    ).toStrictEqual(refusal("sparse or missing tracked file:"));
    expect((await jj(["sparse", "list"], dir)).out.trim()).toBe("a.txt");
  });

  test("an agx that cannot list runs", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "no-records");
    shim("agx", "echo broken >&2; exit 3");
    expect(await kept(path, "no-records", "broken")).toStrictEqual(
      refusal("broken"),
    );
    shim("agx", `cat "${records}"`);
  });

  test("a machine without rip, before anything changes", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "no-rip");
    const tools = join(scratch, "without-rip");
    await mkdir(tools);
    for (const name of ["agx", "bun", "cat", "git", "jj", "stat"])
      await symlink(
        Bun.which(name, { PATH: `${bin}:${process.env["PATH"]}` }) ?? "",
        join(tools, name),
      );
    const env = baseEnv({ PATH: tools });
    expect(await kept(path, "no-rip", "rip is not on PATH", env)).toStrictEqual(
      refusal("rip is not on PATH"),
    );
    expect((await jj(["workspace", "list"], path)).out).toContain("ws_no-rip:");
  });

  test("a graveyard in memory", async () => {
    const path = await repo('trunk = "main"\n');
    await added(path, "ram");
    expect(
      await kept(path, "ram", "RAM-backed", baseEnv({ FAKE_FS: "ramfs" })),
    ).toStrictEqual(refusal("RAM-backed"));
  });
});

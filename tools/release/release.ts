import { Result, TaggedError } from "better-result";
import {
  CommandNotStarted,
  errorMessage,
  onPathAsync,
  PathMissing,
} from "@agx/shared/system.ts";
import { homedir } from "node:os";
import {
  mkdir,
  rm,
  readdir,
  copyFile,
  cp,
  link,
  realpath,
  stat,
  symlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";

/** The checkout that this script is in. The tests run it from a copy, which REPO_ROOT would leave for the real one. */
export const repository = dirname(dirname(import.meta.dir));
export const packages = new Set([
  "agx",
  "agx-worker",
  "agx-ws",
  "agx-ticket",
  "agx-status",
  "jex",
  "agx-usehooks",
]);
const manifestSchema = z.object({
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/u),
  source: z.string().optional(),
  bin: z.record(z.string().regex(/^[\da-z-]+$/u), z.string()).optional(),
});

export async function run(
  cmd: string[],
  cwd: string,
  options: {
    deadline?: number;
    progress?: boolean;
    completeOnExit?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const started = performance.now();
  let timeout = 120_000;
  if (basename(cmd[0] ?? "") === "brew") timeout = 900_000;
  if (cmd[0] === "gh" && cmd[1] === "release" && cmd[2] === "upload")
    timeout = 600_000;
  if (options.deadline !== undefined)
    timeout = Math.max(1, Math.ceil(options.deadline - started));
  const signal = AbortSignal.timeout(timeout);
  const readers: { cancel: () => Promise<void> }[] = [];
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
    signal,
    onExit() {
      if (options.completeOnExit === true)
        for (const reader of readers) void reader.cancel().catch(() => {});
    },
  });
  let latest = "waiting for download output";
  async function capture(stream: ReadableStream<Uint8Array>) {
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    readers.push(reader);
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      chunks.push(text);
      const line = text
        .split(/[\r\n]/u)
        .findLast((part) => part.trim().length > 0);
      if (line !== undefined) latest = line.slice(-500);
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  }
  const progress =
    options.progress === true
      ? setInterval(() => {
          process.stderr.write(
            `Download progress: ${shellCommand(cmd)}; elapsed ${Math.floor((performance.now() - started) / 1000)} s; ${latest}\n`,
          );
        }, 60_000)
      : undefined;
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    capture(child.stdout),
    capture(child.stderr),
  ]).finally(() => {
    if (progress !== undefined) clearInterval(progress);
  });
  return {
    exit: signal.aborted ? 124 : exit,
    stdout,
    stderr: signal.aborted
      ? `${stderr}\nCommand timed out after ${Math.round(performance.now() - started)} ms (limit ${timeout} ms): ${shellCommand(cmd)}`
      : stderr,
  };
}

/** The release stops here; the message says what is published already and how to go on. */
export class ReleaseStopped extends TaggedError("ReleaseStopped")<{
  message: string;
}> {}

const refuse = (message: string) => Result.err(new ReleaseStopped({ message }));

export async function packageInfo(pkg: string, root = repository) {
  if (!packages.has(pkg)) return refuse(`Unknown package: ${pkg}`);
  const dir = join(root, "tools", pkg);
  const parsed = jsonOf(manifestSchema).safeParse(
    await Bun.file(join(dir, "package.json")).text(),
  );
  if (!parsed.success)
    return refuse(`Invalid package.json for ${pkg}: ${parsed.error.message}`);
  const suite = jsonOf(manifestSchema).safeParse(
    await Bun.file(join(root, "tools/agx/package.json")).text(),
  );
  if (!suite.success) return refuse("Invalid suite manifest");
  const commands = { ...parsed.data.bin };
  return Result.ok({
    pkg,
    dir,
    version: suite.data.version,
    tag: `v${suite.data.version}`,
    commands,
    source: parsed.data.source,
  });
}

export function platform(target?: string) {
  if (target === undefined)
    return Result.ok({ os: process.platform, arch: process.arch });
  const match =
    /^bun-(linux|darwin|windows)-(x64|arm64)(?:-(?:baseline|modern|musl))*$/u.exec(
      target,
    );
  const os = match?.[1];
  const arch = match?.[2];
  if (os === undefined || arch === undefined)
    return refuse(`Invalid Bun target: ${target}`);
  return Result.ok({ os: os === "windows" ? "win32" : os, arch });
}

export const suiteTargets = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-arm64",
];

export function suiteArchiveName(version: string, target: string) {
  const parsed = platform(target);
  if (parsed.isErr()) return parsed;
  return Result.ok(
    `agx-${version}-${parsed.value.os}-${parsed.value.arch}.tar.gz`,
  );
}

export type CommandRunner = typeof run;

/** A command that could not start counts as one that failed; its reason is the stderr. */
async function runOrFail(
  runner: CommandRunner,
  ...call: Parameters<CommandRunner>
): ReturnType<CommandRunner> {
  const ran = await Result.tryPromise({
    try: async () => runner(...call),
    catch: (cause) =>
      new CommandNotStarted({
        command: call[0].join(" "),
        message: errorMessage(cause),
        cause,
      }),
  });
  return ran.isOk()
    ? ran.value
    : { exit: 1, stdout: "", stderr: ran.error.message };
}

export async function build(
  pkg: string,
  target?: string,
  root = repository,
  runner: CommandRunner = run,
) {
  if (pkg === "suite") return buildSuite(target, root, runner);
  return buildMember(pkg, target, root, runner);
}

function isArchiveForVersion(name: string, version: string) {
  return [...packages].some((pkg) => {
    const prefix = `${pkg}-${version}`;
    if (!name.startsWith(prefix)) return false;
    const suffix = name.slice(prefix.length);
    if (pkg === "agx-usehooks") return suffix === ".tgz";
    return /^-(?:linux|darwin|win32)-(?:x64|arm64)\.tar\.gz$/u.test(suffix);
  });
}

async function removeOtherVersionArchives(root: string, version: string) {
  const dist = join(root, "dist");
  const listed = await onPathAsync(dist, async () =>
    readdir(dist, { withFileTypes: true }),
  );
  if (listed.isErr()) {
    if (PathMissing.is(listed.error)) return Result.ok(undefined);
    return refuse(listed.error.message);
  }
  const entries = listed.value;
  for (const entry of entries) {
    if (
      (!entry.isFile() && !entry.isSymbolicLink()) ||
      (!entry.name.endsWith(".tar.gz") && !entry.name.endsWith(".tgz")) ||
      isArchiveForVersion(entry.name, version)
    )
      continue;
    const removed = await onPathAsync(join(dist, entry.name), async () =>
      rm(join(dist, entry.name), { force: true }),
    );
    if (removed.isErr()) return refuse(removed.error.message);
  }
  return Result.ok();
}

async function buildMember(
  pkg: string,
  target?: string,
  root = repository,
  runner: CommandRunner = run,
  suiteBin?: string,
) {
  const info = await packageInfo(pkg, root);
  if (info.isErr()) return info;
  if (Object.keys(info.value.commands).length === 0)
    return buildLibrary(info.value, root, runner);
  const host = platform(target);
  if (host.isErr()) return host;
  const { dir, version, commands } = info.value;
  const cleaned = await removeOtherVersionArchives(root, version);
  if (cleaned.isErr()) return cleaned;
  const stage = join(root, "dist", pkg);
  const bin = suiteBin ?? join(stage, "bin");
  await rm(stage, { recursive: true, force: true });
  await mkdir(bin, { recursive: true });
  const compiled = new Map<string, string>();
  for (const [command, entry] of Object.entries(commands)) {
    const outfile = join(
      bin,
      `${command}${host.value.os === "win32" ? ".exe" : ""}`,
    );
    const existing = compiled.get(entry);
    if (existing !== undefined) {
      await link(existing, outfile);
      continue;
    }
    const args = [
      process.execPath,
      "build",
      "--compile",
      join(dir, entry),
      "--outfile",
      outfile,
    ];
    if (target !== undefined) args.push("--target", target);
    const result = await runner(args, root);
    if (result.exit !== 0)
      return refuse(
        `Build failed for ${command}: ${result.stderr}${result.stdout}`,
      );
    compiled.set(entry, outfile);
  }
  if (suiteBin !== undefined)
    return Result.ok({ archive: "", sha256: "", assets: [] });
  const archive = join(
    root,
    "dist",
    `${pkg}-${version}-${host.value.os}-${host.value.arch}.tar.gz`,
  );
  const packed = await runner(
    ["tar", "-czf", archive, "-C", stage, "bin"],
    root,
  );
  if (packed.exit !== 0) return refuse(`Archive failed: ${packed.stderr}`);
  const sha256 = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(archive).arrayBuffer())
    .digest("hex");
  return Result.ok({ archive, sha256, assets: [{ archive, sha256 }] });
}

async function buildSuite(
  target: string | undefined,
  root: string,
  runner: CommandRunner,
) {
  const suite = await packageInfo("agx", root);
  if (suite.isErr()) return suite;
  const host = platform(target);
  if (host.isErr()) return host;
  const stage = join(root, "dist", "suite");
  const cleaned = await removeOtherVersionArchives(root, suite.value.version);
  if (cleaned.isErr()) return cleaned;
  await rm(stage, { recursive: true, force: true });
  const bin = join(stage, "bin");
  await mkdir(bin, { recursive: true });
  // The launcher resolves the packages from the stage's own node_modules before the repository's.
  const stagedPackages = join(stage, "node_modules/@agx");
  await mkdir(stagedPackages, { recursive: true });
  const stagedLauncher = join(stage, "tools/release/launcher.ts");
  await mkdir(dirname(stagedLauncher), { recursive: true });
  await copyFile(join(root, "tools/release/launcher.ts"), stagedLauncher);
  for (const [library, entry] of [
    ["shared", "src/cli.ts"],
    ["reason-transport", "src/index.ts"],
  ] as const) {
    const source = join(root, "tools", library);
    if (await Bun.file(join(source, entry)).exists())
      await symlink(source, join(stagedPackages, library));
  }
  const guardedEntrypoints = new Map<string, { path: string; command: string }>(
    [
      ["agx-worker", { path: "src/next/cli.ts", command: "agx-worker" }],
      ["jex", { path: "src/jex.ts", command: "jex" }],
    ],
  );
  const commands = new Set<string>();
  for (const member of packages) {
    if (member === "agx-usehooks") continue;
    const info = await packageInfo(member, root);
    if (info.isErr()) return info;
    for (const command of Object.keys(info.value.commands))
      commands.add(command);
    const source = join(root, "tools", member);
    const destination = join(stagedPackages, member);
    const entrypoint = guardedEntrypoints.get(member);
    if (entrypoint === undefined) {
      await symlink(source, destination);
      continue;
    }
    await stageGuardedEntrypoint(source, destination, entrypoint);
  }
  const executable = join(bin, `agx${host.value.os === "win32" ? ".exe" : ""}`);
  const args = [
    process.execPath,
    "build",
    "--compile",
    stagedLauncher,
    "--outfile",
    executable,
  ];
  if (target !== undefined) args.push("--target", target);
  const compiled = await runner(args, root);
  if (compiled.exit !== 0)
    return refuse(
      `Build failed for suite launcher: ${compiled.stderr}${compiled.stdout}`,
    );
  for (const command of commands) {
    const outfile = join(
      bin,
      `${command}${host.value.os === "win32" ? ".exe" : ""}`,
    );
    if (outfile !== executable) await link(executable, outfile);
  }
  for (const staged of ["node_modules", "tools"])
    await rm(join(stage, staged), { recursive: true, force: true });
  const name = suiteArchiveName(
    suite.value.version,
    target ??
      `bun-${host.value.os === "win32" ? "windows" : host.value.os}-${host.value.arch}`,
  );
  if (name.isErr()) return name;
  const archive = join(root, "dist", name.value);
  const packed = await runner(
    ["tar", "-czf", archive, "-C", stage, "bin"],
    root,
  );
  if (packed.exit !== 0) return refuse(`Archive failed: ${packed.stderr}`);
  const sha256 = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(archive).arrayBuffer())
    .digest("hex");
  return Result.ok({
    archive,
    sha256,
    assets: [{ archive, sha256 }],
  });
}

async function stageGuardedEntrypoint(
  source: string,
  destination: string,
  entrypoint: { path: string; command: string },
) {
  const guardedSource = join(source, entrypoint.path);
  if (!(await Bun.file(guardedSource).exists())) {
    await symlink(source, destination);
    return;
  }
  await cp(source, destination, { recursive: true });
  const stagedEntrypoint = join(destination, entrypoint.path);
  const text = await Bun.file(stagedEntrypoint).text();
  await Bun.write(
    stagedEntrypoint,
    text.replaceAll(
      "import.meta.main",
      `Reflect.get(globalThis, "AGX_RELEASE_ENTRYPOINT") === "${entrypoint.command}"`,
    ),
  );
}

export async function suiteNotes(
  root: string,
  previousTag?: string,
  runner: CommandRunner = run,
) {
  const info = await packageInfo("agx", root);
  if (info.isErr()) return info;
  const text = await Bun.file(join(root, "CHANGELOG.md")).text();
  const current = changelogSection(text, info.value.version);
  if (current.isErr() || previousTag === undefined) return current;
  const prior = await runner(
    ["git", "show", previousTag + ":tools/agx/package.json"],
    root,
  );
  if (prior.exit !== 0) return refuse("Cannot read previous suite version");
  const parsed = jsonOf(manifestSchema).safeParse(prior.stdout);
  if (!parsed.success) return refuse("Invalid previous suite manifest");
  if (parsed.data.version === info.value.version) return current;
  const old = changelogSection(text, parsed.data.version);
  if (old.isErr()) return old;
  const start = text.indexOf(current.value.trim());
  const end = text.indexOf(old.value.trim());
  if (end <= start) return refuse("Invalid suite changelog order");
  return Result.ok(text.slice(start, end).trim() + "\n");
}

/** `#src/…` and `@agx/…` resolve only in this repository: name the emitted file by its path instead. */
async function relativeDeclarations(types: string) {
  for await (const file of new Bun.Glob("tools/*/src/**/*.d.ts").scan(types)) {
    const path = join(types, file);
    const own = file.split("/")[1] ?? "";
    const text = await Bun.file(path).text();
    await Bun.write(
      path,
      text.replaceAll(
        /(["'])(?:#src|@agx\/([a-z-]+))\/([^"']+)\.ts\1/gu,
        (_match, quote: string, pkg: string | undefined, module: string) => {
          const target = join("tools", pkg ?? own, "src", `${module}.js`);
          const from = relative(dirname(file), target);
          return `${quote}${from.startsWith(".") ? from : `./${from}`}${quote}`;
        },
      ),
    );
  }
}

const LibraryManifest = z.looseObject({
  dependencies: z.record(z.string(), z.string()).default({}),
});
const WorkspaceManifest = z.looseObject({
  workspaces: z.looseObject({ catalog: z.record(z.string(), z.string()) }),
});

/** What a consumer installs: the built files, no path of this repository, no package that the build bundled. */
function publishedManifest(
  manifest: z.output<typeof LibraryManifest>,
  catalog: Record<string, string>,
  version: string,
  types: string,
) {
  const {
    devDependencies: _dev,
    imports: _imports,
    source: _source,
    ...published
  } = manifest;
  return {
    ...published,
    // Outside this workspace nobody can resolve "catalog:".
    dependencies: Object.fromEntries(
      Object.entries(published.dependencies).map(([name, range]) => [
        name,
        range === "catalog:" ? (catalog[name] ?? range) : range,
      ]),
    ),
    version,
    types,
    exports: { ".": { types, import: "./index.js" } },
    files: ["index.js", "types/", "README.md", "CHANGELOG.md"],
  };
}

/** Build a standalone ESM package; source and declaration paths stay independent. */
async function buildLibrary(
  info: {
    pkg: string;
    dir: string;
    version: string;
    source: string | undefined;
  },
  root: string,
  runner: CommandRunner,
) {
  const { pkg, dir, version, source } = info;
  if (source === undefined)
    return refuse(`Package ${pkg} has no library source entry`);
  const cleaned = await removeOtherVersionArchives(root, version);
  if (cleaned.isErr()) return cleaned;
  const stage = join(root, "dist", pkg);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  const bundled = await runner(
    [
      process.execPath,
      "build",
      join(dir, source),
      "--target",
      "bun",
      "--format",
      "esm",
      "--outfile",
      join(stage, "index.js"),
    ],
    root,
  );
  if (bundled.exit !== 0)
    return refuse(`Library build failed: ${bundled.stderr}${bundled.stdout}`);
  const declarations = await runner(
    [
      process.execPath,
      join(root, "node_modules/typescript/bin/tsc"),
      "--project",
      join(dir, "tsconfig.release.json"),
      "--outDir",
      join(stage, "types"),
      "--listFiles",
    ],
    root,
  );
  if (declarations.exit !== 0)
    return refuse(
      `Declaration build failed: ${declarations.stderr}${declarations.stdout}`,
    );
  // tsc references existing declarations but does not copy them (e.g. vendored types).
  for (const file of declarations.stdout.split("\n")) {
    const rel = relative(root, file.trim());
    if (
      !file.endsWith(".d.ts") ||
      rel.startsWith("..") ||
      rel.split("/").includes("node_modules")
    )
      continue;
    const destination = join(stage, "types", rel);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(file.trim(), destination);
  }
  await relativeDeclarations(join(stage, "types"));
  // Public shared declarations use NodeJS globals; resolve the consumer's optional type peer
  // even when the consumer does not otherwise load Node types.
  const declarationEntry = join(
    stage,
    "types",
    relative(root, join(dir, source)).replace(/\.ts$/u, ".d.ts"),
  );
  await Bun.write(
    declarationEntry,
    `/// <reference types="node" />\n${await Bun.file(declarationEntry).text()}`,
  );
  for (const file of ["package.json", "README.md", "CHANGELOG.md"])
    await copyFile(join(dir, file), join(stage, file));
  const manifest = jsonOf(LibraryManifest).safeParse(
    await Bun.file(join(stage, "package.json")).text(),
  );
  if (!manifest.success) return refuse("Invalid library manifest");
  const workspace = jsonOf(WorkspaceManifest).safeParse(
    await Bun.file(join(root, "package.json")).text(),
  );
  if (!workspace.success)
    return refuse("The root package.json has no workspaces.catalog");
  await Bun.write(
    join(stage, "package.json"),
    JSON.stringify(
      publishedManifest(
        manifest.data,
        workspace.data.workspaces.catalog,
        version,
        `./${relative(stage, declarationEntry)}`,
      ),
      null,
      2,
    ) + "\n",
  );
  const archive = join(root, "dist", `${pkg}-${version}.tgz`);
  const packed = await runner(
    [process.execPath, "pm", "pack", "--ignore-scripts", "--filename", archive],
    stage,
  );
  if (packed.exit !== 0)
    return refuse(`Package archive failed: ${packed.stderr}${packed.stdout}`);
  const sha256 = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(archive).arrayBuffer())
    .digest("hex");
  return Result.ok({ archive, sha256, assets: [{ archive, sha256 }] });
}

export function changelogSection(text: string, version: string) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => {
    const heading = /^##\s+\[?([^\]\s]+)\]?(?:\s|$)/u.exec(line);
    return heading?.[1] === version;
  });
  if (start === -1) return refuse(`CHANGELOG.md has no entry for ${version}`);
  const next = lines.findIndex(
    (line, index) => index > start && /^##\s/u.test(line),
  );
  const section = lines
    .slice(start, next === -1 ? undefined : next)
    .join("\n")
    .trim();
  if (section.split("\n").slice(1).join("\n").trim().length === 0)
    return refuse(`CHANGELOG.md entry for ${version} is empty`);
  return Result.ok(`${section}\n`);
}

/** Shell quoting is for the preview only; execution always uses argument vectors. */
export function shellCommand(args: string[]) {
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

const releaseAssetsSchema = z.object({
  assets: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      size: z.number().int().nonnegative(),
    }),
  ),
});

function commandFailure(
  command: string[],
  result: Awaited<ReturnType<CommandRunner>>,
) {
  const output = [result.stderr.trim(), result.stdout.trim()]
    .filter(Boolean)
    .join("\n");
  return `${shellCommand(command)} exited ${result.exit}: ${output.length > 0 ? output : "no stdout or stderr captured"}`;
}

async function uploadAsset(
  command: string[],
  root: string,
  runner: CommandRunner,
) {
  const failures: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const args = attempt === 1 ? command : [...command, "--clobber"];
    const result = await runner(args, root);
    if (result.exit === 0) return Result.ok(undefined);
    failures.push(`Attempt ${attempt}: ${commandFailure(args, result)}`);
  }
  return refuse(failures.join("\n"));
}

async function canResume(
  tags: string[],
  head: string,
  root: string,
  runner: CommandRunner,
) {
  for (const tag of tags) {
    const local = await runner(["git", "rev-parse", `${tag}^{commit}`], root);
    if (local.exit !== 0 || local.stdout.trim() !== head) return false;
  }
  const remote = await runner(
    [
      "git",
      "ls-remote",
      "--refs",
      "origin",
      ...tags.map((tag) => `refs/tags/${tag}`),
    ],
    root,
  );
  const lines = new Set(remote.stdout.trim().split("\n"));
  return (
    remote.exit === 0 &&
    tags.every((tag) => lines.has(`${head}\trefs/tags/${tag}`))
  );
}

function resumeInstallCommand(machine: MachineOptions) {
  return `mise run release:publish -- suite --yes${(machine.verifyIn ?? []).map((dir) => ` --verify-in ${shellCommand([dir])}`).join("")}`;
}

export async function publish(
  pkg: string,
  yes = false,
  target?: string,
  root = repository,
  runner: CommandRunner = run,
  machine: MachineOptions = {},
) {
  if (pkg !== "suite") return refuse("Use release:publish -- suite");
  const info = await packageInfo("agx", root);
  if (info.isErr()) return info;
  const tag = `v${info.value.version}`;
  const libraryTag = `usehooks-v${info.value.version}`;
  if (target !== undefined)
    return refuse(
      "Suite publishing always builds all supported platforms; omit --target",
    );
  const status = await runner(
    ["git", "status", "--porcelain", "--untracked-files=all"],
    root,
  );
  if (status.exit !== 0)
    return refuse(`Cannot inspect working copy: ${status.stderr}`);
  if (status.stdout.trim().length > 0)
    return refuse(
      "Working copy is dirty; record or remove changes before publishing",
    );
  const existingTags: string[] = [];
  for (const checkedTag of [tag, libraryTag]) {
    const existing = await runner(
      ["git", "show-ref", "--verify", "--quiet", `refs/tags/${checkedTag}`],
      root,
    );
    if (existing.exit === 0) existingTags.push(checkedTag);
    else if (existing.exit !== 1)
      return refuse(`Cannot inspect tag ${checkedTag}: ${existing.stderr}`);
  }
  const head = await runner(["git", "rev-parse", "HEAD"], root);
  if (head.exit !== 0) return refuse(`Cannot resolve HEAD: ${head.stderr}`);
  const alpha = await runner(
    ["git", "rev-parse", "--verify", "refs/heads/alpha"],
    root,
  );
  if (alpha.exit !== 0)
    return refuse(`Cannot resolve refs/heads/alpha: ${alpha.stderr}`);
  const headCommit = head.stdout.trim();
  const alphaCommit = alpha.stdout.trim();
  if (headCommit !== alphaCommit)
    return refuse(
      `Publish requires HEAD ${headCommit} to match refs/heads/alpha ${alphaCommit}`,
    );
  let resume = false;
  if (existingTags.length > 0) {
    if (existingTags.length !== 2)
      return refuse(`Tag already exists: ${existingTags[0]}`);
    if (!(await canResume(existingTags, headCommit, root, runner)))
      return refuse(
        `Tag already exists: ${existingTags[0]}; cannot confirm both remote tags at HEAD`,
      );
    resume = true;
  }
  const section = await suiteNotes(root);
  if (section.isErr()) return section;
  const commands = [
    ["git", "tag", tag, headCommit],
    ["git", "tag", libraryTag, headCommit],
    [
      "git",
      "push",
      "--atomic",
      "origin",
      "refs/heads/alpha:refs/heads/alpha",
      `refs/tags/${tag}:refs/tags/${tag}`,
      `refs/tags/${libraryTag}:refs/tags/${libraryTag}`,
    ],
  ];
  let workflowUrl = `https://github.com/fuyutarow/agx/actions/workflows/release.yml?query=branch%3A${tag}`;
  const recovery: string[] = [];
  for (const command of yes && !resume ? commands : []) {
    const result = await runner(command, root);
    if (
      result.exit !== 0 &&
      command[1] === "push" &&
      (await canResume([tag, libraryTag], headCommit, root, runner))
    )
      return refuse(
        `Release stopped at ${commandFailure(command, result)}\nPublished ${tag} and ${libraryTag} at ${headCommit}. Resume installation: ${resumeInstallCommand(machine)}`,
      );
    if (result.exit !== 0)
      return refuse(`Release stopped at ${commandFailure(command, result)}`);
  }
  if (yes) {
    const runs = await runOrFail(
      runner,
      [
        "gh",
        "run",
        "list",
        "--workflow",
        "release.yml",
        "--commit",
        headCommit,
        "--json",
        "url",
        "--limit",
        "1",
      ],
      root,
    );
    const parsed = jsonOf(z.array(z.object({ url: z.url() }))).safeParse(
      runs.stdout,
    );
    if (runs.exit === 0 && parsed.success && parsed.data[0] !== undefined) {
      workflowUrl = parsed.data[0].url;
    } else {
      recovery.push(
        "No workflow run found after the tag push. If no run appears, dispatch the existing tags without deleting or moving them:",
        ...[tag, libraryTag].map(
          (releaseTag) =>
            `gh workflow run release.yml --ref alpha -f tag=${releaseTag}`,
        ),
      );
      process.stdout.write(`${workflowUrl}\n${recovery.join("\n")}\n`);
    }
    const installed = await machineSwap(
      info.value.version,
      machine,
      root,
      runner,
    );
    if (installed.isErr()) {
      return refuse(
        `${installed.error.message}\nPublished ${tag} and ${libraryTag} at ${headCommit}. Resume installation: ${resumeInstallCommand(machine)}`,
      );
    }
  }
  return Result.ok({
    commands: (resume ? [] : commands).map((command) => shellCommand(command)),
    workflowUrl,
    dryRun: !yes,
  });
}

/** Runner-side release: uses the same builders and upload verification as before. */
export async function publishCI(
  releaseTag?: string,
  root = repository,
  runner: CommandRunner = run,
) {
  const info = await packageInfo("agx", root);
  if (info.isErr()) return info;
  const tag = info.value.tag;
  const libraryTag = `usehooks-v${info.value.version}`;
  if (
    releaseTag !== undefined &&
    releaseTag !== tag &&
    releaseTag !== libraryTag
  )
    return refuse(`Tag does not match suite version: ${releaseTag}`);
  const head = await runner(["git", "rev-parse", "HEAD"], root);
  if (head.exit !== 0) return refuse("Cannot resolve HEAD");
  const previous = await runner(
    ["git", "describe", "--tags", "--match", "v[0-9]*", "--abbrev=0", "HEAD^"],
    root,
  );
  if (previous.exit !== 0 && previous.exit !== 128)
    return refuse("Cannot resolve previous suite tag");
  const section = await suiteNotes(
    root,
    previous.exit === 0 ? previous.stdout.trim() : undefined,
    runner,
  );
  if (section.isErr()) return section;
  const suiteAssets: { archive: string; sha256: string }[] = [];
  for (const compileTarget of releaseTag === libraryTag ? [] : suiteTargets) {
    const built = await build("suite", compileTarget, root, runner);
    if (built.isErr()) return built;
    suiteAssets.push(...built.value.assets);
  }
  const library =
    releaseTag === tag
      ? Result.ok({ assets: [] })
      : await build("agx-usehooks", undefined, root, runner);
  if (library.isErr()) return library;
  const notes = join(root, "dist/suite/release-notes.md");
  await Bun.write(notes, section.value);
  const commands: string[] = [];
  for (const release of [
    { tag: libraryTag, assets: library.value.assets, latest: false },
    { tag, assets: suiteAssets, latest: true },
  ].filter(
    (candidate) => releaseTag === undefined || candidate.tag === releaseTag,
  )) {
    const published = await publishAssets(
      release.tag,
      release.assets,
      release.latest,
      notes,
      true,
      root,
      runner,
    );
    if (published.isErr()) return published;
    commands.push(...published.value);
  }
  return Result.ok({
    archive: suiteAssets[0]?.archive ?? "",
    sha256: suiteAssets[0]?.sha256 ?? "",
    assets: [...suiteAssets, ...library.value.assets],
    commands,
    dryRun: false,
  });
}

async function publishAssets(
  tag: string,
  releaseAssets: { archive: string; sha256: string }[],
  latest: boolean,
  notes: string,
  yes: boolean,
  root: string,
  runner: CommandRunner,
) {
  const assets = await Promise.all(
    releaseAssets.map(async ({ archive }) => ({
      archive,
      name: basename(archive),
      size: (await stat(archive)).size,
    })),
  );
  const create = [
    "gh",
    "release",
    "create",
    tag,
    "--draft",
    "--title",
    tag,
    "--notes-file",
    notes,
    "--verify-tag",
  ];
  const upload = (archive: string, retry = false) => [
    "gh",
    "release",
    "upload",
    tag,
    archive,
    ...(retry ? ["--clobber"] : []),
  ];
  const view = ["gh", "release", "view", tag, "--json", "assets"];
  const edit = [
    "gh",
    "release",
    "edit",
    tag,
    "--draft=false",
    latest ? "--latest" : "--latest=false",
  ];
  const tags: string[][] = [];
  const commands = [
    ...tags,
    create,
    ...assets.map((asset) => upload(asset.archive)),
    view,
    edit,
  ];
  if (!yes) return Result.ok(commands.map((command) => shellCommand(command)));
  const recovery = [
    `Recover the existing draft ${tag}; do not re-create the release or rerun publish:`,
    ...assets.map((asset) => shellCommand(upload(asset.archive, true))),
    shellCommand(view),
    `Check every asset is uploaded with these byte sizes: ${assets.map((asset) => `${asset.name}=${asset.size}`).join(", ")}. Only then run:`,
    shellCommand(edit),
  ].join("\n");
  for (const command of [...tags, create]) {
    const result = await runner(command, root);
    if (result.exit !== 0)
      return refuse(
        `Release stopped at ${commandFailure(command, result)}${command === create ? `\nCreation may have left a draft; inspect it first.\n${recovery}` : ""}`,
      );
  }
  const uploads = await Promise.all(
    assets.map(async ({ archive, name }) => ({
      name,
      uploaded: await uploadAsset(upload(archive), root, runner),
    })),
  );
  for (const { name, uploaded } of uploads)
    if (uploaded.isErr())
      return refuse(
        `Asset upload failed for ${name} after 3 attempts. Draft ${tag} retained.\n${uploaded.error.message}\n${recovery}`,
      );
  const inspected = await runner(view, root);
  if (inspected.exit !== 0)
    return refuse(
      `Cannot verify assets ${assets.map((asset) => asset.name).join(", ")}. Draft ${tag} retained.\n${commandFailure(view, inspected)}\n${recovery}`,
    );
  const remote = jsonOf(releaseAssetsSchema).safeParse(inspected.stdout);
  if (!remote.success)
    return refuse(
      `Cannot verify assets ${assets.map((asset) => asset.name).join(", ")}: invalid gh release view response: ${remote.error.message}. Draft ${tag} retained.\n${recovery}`,
    );
  for (const asset of assets) {
    const matches = remote.data.assets.filter(
      (entry) => entry.name === asset.name,
    );
    const found = matches[0];
    if (
      matches.length !== 1 ||
      found?.state !== "uploaded" ||
      found.size !== asset.size
    )
      return refuse(
        `Asset verification failed for ${asset.name}: expected uploaded, ${asset.size} bytes; got ${JSON.stringify(matches)}. Draft ${tag} retained.\n${recovery}`,
      );
  }
  const published = await runner(edit, root);
  if (published.exit !== 0)
    return refuse(
      `Release finalization failed for ${tag}. Assets verified; inspect the release state before recovery.\n${commandFailure(edit, published)}\n${recovery}`,
    );
  return Result.ok(commands.map((command) => shellCommand(command)));
}

export type MachineOptions = {
  verifyIn?: string[] | undefined;
  waitSeconds?: number | undefined;
  pollSeconds?: number | undefined;
  formulaSeconds?: number | undefined;
};

/** Wait for the tap formula, install through Homebrew, and verify PATH consumers. */
export async function machineSwap(
  version: string,
  options: MachineOptions = {},
  root = repository,
  runner: CommandRunner = run,
) {
  const home = homedir();
  const execute: CommandRunner = async (cmd, cwd, commandOptions) =>
    runOrFail(runner, cmd, cwd, commandOptions);
  const waitSeconds = options.waitSeconds ?? 900;
  const pollSeconds = options.pollSeconds ?? 5;
  const formulaSeconds = options.formulaSeconds ?? 900;
  if (
    !Number.isFinite(formulaSeconds) ||
    formulaSeconds <= 0 ||
    formulaSeconds * 1000 > 2_147_483_647
  )
    return refuse(
      `formula-wait in ${root}: invalid formula interval (expected positive seconds, at most 2147483.647)`,
    );
  if (
    !Number.isFinite(waitSeconds) ||
    waitSeconds < 0 ||
    !Number.isFinite(pollSeconds) ||
    pollSeconds <= 0
  )
    return refuse(`asset-wait in ${root}: invalid wait or poll interval`);
  const expected: string[] = [];
  for (const target of suiteTargets) {
    const name = suiteArchiveName(version, target);
    if (name.isErr()) return name;
    expected.push(name.value);
  }
  const deadline = performance.now() + waitSeconds * 1000;
  while (true) {
    let detail: string;
    const view = await execute(
      [
        "gh",
        "release",
        "view",
        `v${version}`,
        "--repo",
        "fuyutarow/agx",
        "--json",
        "assets,isDraft",
      ],
      root,
      { deadline },
    );
    const parsed = jsonOf(
      releaseAssetsSchema.extend({ isDraft: z.boolean() }),
    ).safeParse(view.stdout);
    if (view.exit === 0 && parsed.success) {
      const missing = expected.filter((name) => {
        const matches = parsed.data.assets.filter(
          (asset) => asset.name === name,
        );
        return (
          matches.length !== 1 ||
          matches[0]?.state !== "uploaded" ||
          matches[0].size <= 0
        );
      });
      const ready = !parsed.data.isDraft && missing.length === 0;
      detail = ready
        ? "ready"
        : `draft=${parsed.data.isDraft}; missing or incomplete: ${missing.join(", ")}`;
    } else detail = `${view.stderr} ${view.stdout}`.trim();
    if (detail === "ready") break;
    if (performance.now() >= deadline)
      return refuse(
        `asset-wait in ${root}: v${version}: timed out after ${waitSeconds * 1000} ms: ${detail}`,
      );
    await Bun.sleep(
      Math.min(pollSeconds * 1000, Math.max(0, deadline - performance.now())),
    );
  }
  const trigger = [
    "gh",
    "workflow",
    "run",
    "update-formulas.yml",
    "-R",
    "fuyutarow/homebrew-tap",
    "-f",
    "tool=agx",
  ];
  const started = await execute(trigger, root);
  if (started.exit !== 0) {
    process.stderr.write(
      `WARNING: tap formula workflow was not started: ${started.stderr}${started.stdout}\n`,
    );
  } else {
    // The page, not a run: the newest run listed right after the start is often the previous one.
    process.stdout.write(
      "Tap formula workflow: https://github.com/fuyutarow/homebrew-tap/actions/workflows/update-formulas.yml\n",
    );
  }
  const branch = await execute(
    ["gh", "api", "repos/fuyutarow/homebrew-tap", "--jq", ".default_branch"],
    root,
  );
  const defaultBranch = branch.stdout.trim();
  if (branch.exit !== 0 || !/^[\w.-]+$/u.test(defaultBranch))
    return refuse(
      `formula-wait in ${root}: cannot resolve tap default branch: ${branch.stderr}${branch.stdout}`,
    );
  // The API, not raw.githubusercontent.com: that one may serve the previous formula for five minutes.
  const readFormula = [
    "gh",
    "api",
    "-H",
    "Accept: application/vnd.github.raw+json",
    `repos/fuyutarow/homebrew-tap/contents/Formula/agx.rb?ref=${defaultBranch}`,
  ];
  const formulaDeadline = performance.now() + formulaSeconds * 1000;
  while (true) {
    const fetched = await execute(readFormula, root, {
      deadline: formulaDeadline,
    });
    const formulaVersion = fetched.stdout.match(
      /^\s*version\s+"([^"]+)"/mu,
    )?.[1];
    if (fetched.exit === 0 && formulaVersion === version) break;
    if (performance.now() >= formulaDeadline)
      return refuse(
        `formula-wait in ${root}: Formula/agx.rb on ${defaultBranch} did not name ${version} within ${formulaSeconds * 1000} ms; ${fetched.stderr}${fetched.stdout}`,
      );
    await Bun.sleep(
      Math.min(
        pollSeconds * 1000,
        Math.max(0, formulaDeadline - performance.now()),
      ),
    );
  }
  const brew = "/home/linuxbrew/.linuxbrew/bin/brew";
  const updated = await execute([brew, "update"], home);
  if (updated.exit !== 0)
    return refuse(`brew update in ${home}: ${updated.stderr}${updated.stdout}`);
  const installed = await execute([brew, "list", "--formula", "agx"], home);
  const upgrading = installed.exit === 0;
  const install = await execute(
    [brew, upgrading ? "upgrade" : "install", "fuyutarow/tap/agx"],
    home,
    { env: { HOMEBREW_NO_INSTALL_CLEANUP: "1" } },
  );
  if (install.exit !== 0)
    return refuse(
      `brew ${upgrading ? "upgrade" : "install"} in ${home}: ${install.stderr}${install.stdout}`,
    );
  const prefix = await execute([brew, "--prefix"], home);
  const brewPrefix = resolve(prefix.stdout.trim());
  if (prefix.exit !== 0 || prefix.stdout.trim() === "")
    return refuse(`brew prefix in ${home}: ${prefix.stderr}${prefix.stdout}`);
  const directories = [
    ...new Set([
      home,
      ...(options.verifyIn ?? []).map((dir) => resolve(root, dir)),
    ]),
  ];
  for (const dir of directories) {
    const located = await execute(["which", "agx"], dir);
    const executable = located.stdout.trim();
    if (
      located.exit !== 0 ||
      executable === "" ||
      !resolve(executable).startsWith(`${brewPrefix}/`)
    )
      return refuse(
        `verify in ${dir}: PATH resolves agx to non-Homebrew location ${executable.length > 0 ? executable : "<missing>"} (Homebrew prefix ${brewPrefix})`,
      );
    const resolved = await onPathAsync(executable, async () =>
      realpath(executable),
    );
    if (resolved.isErr())
      return refuse(
        `verify in ${dir}: PATH resolves agx to ${executable}, which Homebrew cannot resolve: ${resolved.error.message}`,
      );
    const resolvedExecutable = resolved.value;
    if (!resolvedExecutable.startsWith(`${brewPrefix}/`))
      return refuse(
        `verify in ${dir}: PATH resolves agx to non-Homebrew location ${resolvedExecutable} (Homebrew prefix ${brewPrefix})`,
      );
    const checked = await execute(["agx", "-V"], dir);
    if (
      checked.exit !== 0 ||
      checked.stderr !== "" ||
      (checked.stdout !== `agx ${version}\n` &&
        checked.stdout !== `agx ${version}`)
    )
      return refuse(
        `verify in ${dir}: expected agx ${version}; exit ${checked.exit}; stdout=${JSON.stringify(checked.stdout)} stderr=${JSON.stringify(checked.stderr)}`,
      );
    process.stdout.write(`OK ${dir}: agx ${version}\n`);
  }
  return Result.ok(undefined);
}

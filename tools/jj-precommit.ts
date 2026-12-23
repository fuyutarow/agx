#!/usr/bin/env bun
// Shared J1 snapshot interface for commit-gate consumers. No Git index is involved.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix } from "node:path";

export type JjPrecommit = {
  root: string;
  rev: string;
  base: string;
  paths: string[];
};

function fatal(message: string): never {
  process.stderr.write(`FATAL: precommit: ${message}\n`);
  process.exit(2);
}

export function validPath(path: string): boolean {
  const parts = path.split("/");
  return (
    path !== "" &&
    !isAbsolute(path) &&
    !path.includes("\0") &&
    !parts.includes("..") &&
    !parts.includes(".git") &&
    !parts.includes(".jj")
  );
}

export function selected(paths: readonly string[], path: string): boolean {
  return paths.some((raw) => {
    const prefix = posix.normalize(raw).replace(/\/$/u, "");
    return prefix === "." || path === prefix || path.startsWith(`${prefix}/`);
  });
}

export const filesets = (paths: readonly string[]): string[] =>
  paths.map((path) => `root:${JSON.stringify(path)}`);

export function jjRead(args: string[], root = process.cwd()): Buffer {
  const result = Bun.spawnSync(["jj", "--ignore-working-copy", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  if (result.exitCode !== 0)
    fatal(`jj ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout;
}

export function jjContext(): JjPrecommit | undefined {
  const vcs = process.env["PRECOMMIT_VCS"];
  if (vcs === undefined) return undefined;
  if (vcs !== "jj") fatal(`unsupported PRECOMMIT_VCS=${vcs}`);
  const {
    PRECOMMIT_PATHS_FILE: file,
    PRECOMMIT_REV: rev,
    PRECOMMIT_BASE: base,
  } = process.env;
  if (file === undefined || rev === undefined || base === undefined)
    fatal(
      "jj mode needs PRECOMMIT_PATHS_FILE, PRECOMMIT_REV and PRECOMMIT_BASE",
    );
  if (![rev, base].every((id) => /^[0-9a-f]{40,64}$/u.test(id)))
    fatal("PRECOMMIT_REV and PRECOMMIT_BASE must be full commit IDs");
  const text = readFileSync(file, "utf8");
  if (!text.endsWith("\0"))
    fatal("PRECOMMIT_PATHS_FILE must be NUL-terminated");
  const paths = text.slice(0, -1).split("\0");
  if (!paths.every((path) => validPath(path)))
    fatal("invalid repo-relative selected path");
  const root = jjRead(["root"]).toString().trim();
  return { root, rev, base, paths };
}

export function jjFiles(rev: string, root: string): string[] {
  return jjRead(["file", "list", "-r", rev, "-T", 'path ++ "\\0"'], root)
    .toString()
    .split("\0")
    .filter((path) => path !== "");
}

export function jjChanged(context: JjPrecommit): string[] {
  const args = ["diff", "--from", context.base, "--to", context.rev];
  // The agreed enumeration. The template form also preserves embedded newlines in paths.
  jjRead([...args, "--name-only"], context.root);
  const changed = jjRead([...args, "-T", 'path ++ "\\0"'], context.root)
    .toString()
    .split("\0")
    .filter((path) => path !== "" && selected(context.paths, path));
  // A rename's --name-only entry is its destination; include selected deleted sources too.
  const present = new Set(jjFiles(context.rev, context.root));
  return [
    ...new Set([
      ...changed,
      ...jjFiles(context.base, context.root).filter(
        (path) => !present.has(path) && selected(context.paths, path),
      ),
    ]),
  ];
}

/** The bytes of many files of one revision, read by one jj process. */
export function jjContents(
  context: JjPrecommit,
  rev: string,
  paths: readonly string[],
): Map<string, Buffer> {
  const contents = new Map<string, Buffer>();
  if (paths.length === 0) return contents;
  // jj prints the template before each file. The marker is new for this call, so no file contains it.
  const marker = Buffer.from(`\0${crypto.randomUUID()}\0`);
  const output = jjRead(
    [
      "file",
      "show",
      "-r",
      rev,
      "-T",
      `${JSON.stringify(marker.toString()).replaceAll("\\u0000", "\\0")} ++ path ++ "\\0"`,
      "--",
      ...paths.map((path) => `root-file:${JSON.stringify(path)}`),
    ],
    context.root,
  );
  let start = output.indexOf(marker);
  while (start !== -1) {
    const name = start + marker.length;
    const body = output.indexOf(0, name) + 1;
    const next = output.indexOf(marker, body);
    contents.set(
      output.subarray(name, body - 1).toString(),
      output.subarray(body, next === -1 ? output.length : next),
    );
    start = next;
  }
  const missing = paths.filter((path) => !contents.has(path));
  if (missing.length > 0)
    fatal(`jj printed no content for ${missing.join(", ")} at ${rev}`);
  return contents;
}

// Collection gates need the candidate tree: BASE with only selected paths from REV overlaid.
export function jjCandidate(context: JjPrecommit): Map<string, string> {
  const entries = new Map(
    jjFiles(context.base, context.root)
      .filter((path) => !selected(context.paths, path))
      .map((path) => [path, context.base]),
  );
  for (const path of jjFiles(context.rev, context.root)) {
    if (selected(context.paths, path)) entries.set(path, context.rev);
  }
  return entries;
}

/** Snapshot executability is needed by the Bun script floor, independent of the worktree. */
function writeSnapshotFile(
  target: string,
  content: Buffer,
  executable: boolean,
): void {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  if (executable) chmodSync(target, 0o755);
}

export function jjExport(
  context: JjPrecommit,
  destination: string,
  entries: ReadonlyMap<string, string>,
): void {
  for (const rev of new Set(entries.values())) {
    const paths = [...entries].flatMap(([path, at]) =>
      at === rev ? path : [],
    );
    const unsafe = paths.find((path) => !validPath(path));
    if (unsafe !== undefined) fatal(`unsafe snapshot path: ${unsafe}`);
    const executable = new Set(
      jjRead(
        ["file", "list", "-r", rev, "-T", 'if(executable, path ++ "\\0")'],
        context.root,
      )
        .toString()
        .split("\0"),
    );
    for (const [path, content] of jjContents(context, rev, paths))
      writeSnapshotFile(join(destination, path), content, executable.has(path));
  }
}

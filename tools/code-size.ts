// Code lines of the working tree, as tables or as JSON: which part of agx they are in, and which language. scc counts them; it leaves
// out what .gitignore names, and this leaves out folders that begin with a dot, where the shared copies are.
// Exit 0 / 2 invalid input, scc missing, or an answer of scc that cannot be read.
import { Result, TaggedError } from "better-result";
import { cli } from "cleye";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const Counted = jsonOf(
  z.array(
    z.object({
      Name: z.string(),
      Files: z.array(
        z.object({
          Location: z.string(),
          Lines: z.number().int().nonnegative(),
          Code: z.number().int().nonnegative(),
        }),
      ),
    }),
  ),
);

const groupNames = [
  "製品コード",
  "テスト",
  "開発・検証の道具",
  "その他",
] as const;
type Place = { group: (typeof groupNames)[number]; row: string };

const TEST =
  /(?:^|\/)(?:tests?|__tests__|fixtures?)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/u;

/** The table row of a file: a package, or the folder that it is in. */
export function placement(path: string): Place {
  const packageName = path.match(/^tools\/([^/]+)\/(?:src|tests)\//u)?.[1];
  const parent = path.split("/").slice(0, -1).join("/");
  const directory = parent === "" ? "root" : parent;
  if (TEST.test(path))
    return { group: "テスト", row: packageName ?? directory };
  if (packageName !== undefined)
    return { group: "製品コード", row: packageName };
  const tool = path.match(/^tools\/(?:(changeset|release)\/|[^/]+\.ts$)/u);
  if (tool !== null)
    return { group: "開発・検証の道具", row: tool[1] ?? "tools" };
  return { group: "その他", row: directory };
}

/** scc did not run to its end, or its answer has another shape. */
class CountUnreadable extends TaggedError("CountUnreadable")<{
  message: string;
}> {}

type SourceFile = Place & {
  path: string;
  language: string;
  lines: number;
  code: number;
};

export function filesOf(answer: string): Result<SourceFile[], CountUnreadable> {
  const counted = Counted.safeParse(answer);
  if (!counted.success)
    return Result.err(
      new CountUnreadable({ message: "scc gave JSON of another shape" }),
    );
  const files = counted.data.flatMap(({ Name, Files }) =>
    Files.map(({ Location, Lines, Code }) => {
      const path = Location.replace(/^\.\//u, "");
      const place = placement(path);
      return { path, language: Name, lines: Lines, code: Code, ...place };
    }),
  );
  return Result.ok(
    files
      .filter(({ path }) => !path.startsWith("."))
      .toSorted((a, b) => a.path.localeCompare(b.path)),
  );
}

const codeOf = (files: SourceFile[]): number =>
  files.reduce((sum, { code }) => sum + code, 0);
const grouped = (value: number): string => value.toLocaleString("en-US");

type Row = Record<string, string>;

/** One line for each group and, below it, for each of its rows, the largest first. */
function rowsOf(
  files: SourceFile[],
  columns: (some: SourceFile[], isGroup: boolean) => Row,
): Row[] {
  const named = (name: string, some: SourceFile[], isGroup: boolean): Row =>
    Object.assign({ 区分: name }, columns(some, isGroup));
  return groupNames.flatMap((group) => {
    const own = files.filter((file) => file.group === group);
    const rows = Array.from(Map.groupBy(own, ({ row }) => row))
      .toSorted(([, a], [, b]) => codeOf(b) - codeOf(a))
      .map(([row, some]) => named(`├ ${row}`, some, false));
    return [named(group, own, true)].concat(rows);
  });
}

/** Numbers stand to the right. */
function table(rows: Row[]): string {
  const widthOf = (column: string): number =>
    Math.max(
      Bun.stringWidth(column),
      ...rows.map((row) => (row[column] ?? "").length),
    );
  const aligned = (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row).map(([column, value]) => [
        column,
        column === "区分" ? value : value.padStart(widthOf(column)),
      ]),
    );
  return Bun.inspect.table(rows.map((row) => aligned(row)));
}

function render(files: SourceFile[]): string {
  const typescript = files.filter(({ language }) =>
    ["TypeScript", "TSX"].includes(language),
  );
  const total = codeOf(typescript);
  const languages = [...new Set(files.map((file) => file.language))].toSorted();
  const byLanguage = (some: SourceFile[]): Row => ({
    ...Object.fromEntries(
      languages.map((language) => [
        language,
        grouped(codeOf(some.filter((file) => file.language === language))),
      ]),
    ),
    合計: grouped(codeOf(some)),
  });
  const byShare = (some: SourceFile[], isGroup: boolean): Row => ({
    行数: grouped(codeOf(some)),
    割合: isGroup ? `${Math.round((codeOf(some) / total) * 100)}%` : "",
  });
  const first = table([
    { 区分: "TS/TSX 合計", 行数: grouped(total), 割合: "" },
    ...rowsOf(typescript, byShare),
  ]);
  const second = table([
    ...rowsOf(files, byLanguage),
    { 区分: "合計", ...byLanguage(files) },
  ]);
  return `${first}\n\n${second}\n`;
}

function rejectPrototypeFlag(type: string, flag: string): void {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("FATAL: unsupported --__proto__\n");
    process.exit(2);
  }
}

async function count(): Promise<Result<SourceFile[], CountUnreadable>> {
  if (Bun.which("scc") === null)
    return Result.err(
      new CountUnreadable({ message: "scc is missing; run mise install" }),
    );
  const child = Bun.spawn(["scc", ".", "--by-file", "--format", "json"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit === 0) return filesOf(stdout);
  return Result.err(
    new CountUnreadable({
      message: `scc exit ${exit}: ${stderr.slice(0, 8_000)}`,
    }),
  );
}

async function main(): Promise<void> {
  const args = cli({
    name: "loc",
    parameters: [],
    flags: { json: { type: Boolean, description: "Emit only JSON" } },
    // Cleye's strict mode exits 1; this command's invalid-input contract is 2.
    strictFlags: false,
    ignoreArgv: rejectPrototypeFlag,
  });
  if (args._.length > 0 || Object.keys(args.unknownFlags).length > 0) {
    process.stderr.write("FATAL: unsupported arguments\n");
    process.exitCode = 2;
    return;
  }
  const files = await count();
  if (files.isErr()) {
    process.stderr.write(`FATAL: ${files.error.message}\n`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(
    args.flags.json === true
      ? `${JSON.stringify({ code: codeOf(files.value), files: files.value })}\n`
      : render(files.value),
  );
}

if (import.meta.main) await main();

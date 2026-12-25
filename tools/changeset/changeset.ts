import { Result, TaggedError } from "better-result";
import { onPathAsync } from "@agx/shared/system.ts";
import { access as accessPath } from "node:fs/promises";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cli } from "cleye";
import { jsonOf, z } from "@agx/shared/zod.ts";

/** The checkout that this script is in. The tests run it from a copy, which REPO_ROOT would leave for the real one. */
export const repository = dirname(dirname(import.meta.dir));
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The changeset, its package or its version is not usable; the message says what to repair. */
export class ChangesetRefused extends TaggedError("ChangesetRefused")<{
  message: string;
}> {}

/** Directory names identify packages; manifest names may be scoped. */
export async function readPackage(root: string, pkg: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(pkg))
    return Result.err(
      new ChangesetRefused({ message: `Unknown package: ${pkg}` }),
    );
  const dir = join(root, "tools", pkg);
  const manifest = Bun.file(join(dir, "package.json"));
  if (!(await manifest.exists()))
    return Result.err(
      new ChangesetRefused({
        message: `Unknown package: ${pkg} (expected tools/${pkg}/package.json)`,
      }),
    );
  const parsed = jsonOf(z.record(z.string(), z.unknown())).safeParse(
    await manifest.text(),
  );
  if (!parsed.success)
    return Result.err(
      new ChangesetRefused({
        message: `tools/${pkg}/package.json: invalid package JSON or missing version`,
      }),
    );
  const version = z.string().safeParse(parsed.data["version"]);
  if (!version.success)
    return Result.err(
      new ChangesetRefused({
        message: `tools/${pkg}/package.json: missing version`,
      }),
    );
  return Result.ok({
    dir,
    manifest: { ...parsed.data, version: version.data },
  });
}

const pathExists = async (path: Parameters<typeof accessPath>[0]) =>
  accessPath(path).then(
    () => true,
    () => false,
  );

const BumpSchema = z.enum(["patch", "minor", "major"]);

export const ChangesetSchema = z.strictObject({
  bump: BumpSchema,
  entry: z
    .string()
    .trim()
    .min(1, "entry must not be empty")
    .refine((entry) => !/[\r\n]/u.test(entry), "entry must be one line")
    .refine(
      (entry) => !entry.startsWith("-") && !entry.startsWith("#"),
      "entry must be plain text, not a Markdown bullet or heading",
    ),
});

export type Changeset = z.infer<typeof ChangesetSchema>;

export function parseChangeset(
  text: string,
): Result<Changeset, ChangesetRefused> {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const hasOpeningDelimiter = lines[0] === "---";
  if (hasOpeningDelimiter) lines.shift();

  const bumpLine = lines.shift();
  if (bumpLine === undefined || !bumpLine.startsWith("bump: "))
    return Result.err(
      new ChangesetRefused({ message: "expected bump: patch|minor|major" }),
    );
  const bump = BumpSchema.safeParse(bumpLine.slice("bump: ".length));
  if (!bump.success)
    return Result.err(
      new ChangesetRefused({ message: "bump must be patch, minor, or major" }),
    );

  if (hasOpeningDelimiter && lines.shift() !== "---")
    return Result.err(
      new ChangesetRefused({
        message: "expected closing --- delimiter after bump",
      }),
    );
  if (lines[0] === "") lines.shift();

  const checked = ChangesetSchema.safeParse({
    bump: bump.data,
    entry: lines.join("\n"),
  });
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return Result.err(
      new ChangesetRefused({ message: issue?.message ?? "invalid changeset" }),
    );
  }
  return Result.ok(checked.data);
}

/** The canonical Markdown form retained by the repository formatter. */
export function formatChangeset(changeset: Changeset): string {
  return `---\nbump: ${changeset.bump}\n---\n\n${changeset.entry}\n`;
}

export function changesetDiagnostic(path: string, reason: string): string {
  return `${path}: ${reason}; create a correct changeset with mise run changeset -- [pkg] <patch|minor|major> "<entry>"`;
}

const rejectPrototypeFlag = (type: string, flag: string): void => {
  if (type === "unknown-flag" && flag === "__proto__") {
    process.stderr.write("FATAL: unknown option --__proto__\n");
    process.exit(2);
  }
};

function slugOf(entry: string): string {
  const slug = entry
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, 64)
    .replace(/-$/u, "");
  return slug.length === 0 ? "change" : slug;
}

async function uniqueSlug(changesDir: string, base: string): Promise<string> {
  let slug = base;
  let suffix = 2;
  while (await pathExists(join(changesDir, `${slug}.md`))) {
    slug = `${base}-${suffix}`;
    suffix++;
  }
  return slug;
}

export async function writeChangeset(
  root: string,
  tool: string,
  bump: string,
  entry: string,
): Promise<Result<string, ChangesetRefused>> {
  const checked = ChangesetSchema.safeParse({ bump, entry });
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return Result.err(
      new ChangesetRefused({ message: issue?.message ?? "invalid changeset" }),
    );
  }

  const info = await readPackage(root, tool);
  if (info.isErr()) return info;
  const changesDir = join(root, ".changes");
  return (
    await onPathAsync(changesDir, async () => {
      await mkdir(changesDir, { recursive: true });
      const slug = await uniqueSlug(changesDir, slugOf(checked.data.entry));
      const path = join(changesDir, `${slug}.md`);
      await writeFile(path, formatChangeset(checked.data), { flag: "wx" });
      return `.changes/${slug}.md`;
    })
  ).mapError((error) => new ChangesetRefused({ message: error.message }));
}

async function main() {
  const parsed = cli({
    name: "changeset",
    parameters: ["<args...>"],
    strictFlags: true,
    ignoreArgv: rejectPrototypeFlag,
  });
  if (parsed._.length !== 3 && parsed._.length !== 2) {
    process.stderr.write(
      'FATAL: usage: mise run changeset -- [pkg] <patch|minor|major> "<entry>"\n',
    );
    process.exitCode = 2;
  } else
    writeResult(
      await writeChangeset(
        repository,
        parsed._.length === 3 ? String(parsed._[0]) : "agx",
        String(parsed._.at(-2)),
        String(parsed._.at(-1)),
      ),
    );
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    process.stderr.write(`FATAL: ${errorMessage(error)}\n`);
    process.exitCode = 2;
  });

function writeResult(result: Result<string, ChangesetRefused>): void {
  if (result.isErr()) {
    process.stderr.write(`FATAL: ${result.error.message}\n`);
    process.exitCode = 2;
  } else process.stdout.write(`WROTE ${result.value}\n`);
}

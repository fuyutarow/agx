import { Result, TaggedError } from "better-result";
import {
  CommandNotStarted,
  errorMessage,
  onPathAsync,
  parseToml,
  type PathError,
  PathMissing,
} from "#src/system.ts";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { JJ_READ_ARGS, readPastWriters } from "#src/jj-read.ts";
import { readonlyCommand } from "#src/readonly-command.ts";
import { z } from "#src/zod.ts";

/** The configuration, or a file it names, is wrong; the owner repairs it. */
export class ConfigInvalid extends TaggedError("ConfigInvalid")<{
  message: string;
}> {}

/** The repository could not be read in time or was busy: no verdict on the policy. Commands exit 75. */
export class InspectionUnavailable extends TaggedError(
  "InspectionUnavailable",
)<{ message: string }> {}

export type ConfigFailure = ConfigInvalid | InspectionUnavailable;

export const inspectionTimeout = (
  bound: string,
  milliseconds: number,
  argv: string[],
  cwd: string,
) =>
  new InspectionUnavailable({
    message: `inspection timeout ${bound}=${milliseconds}ms; command=${JSON.stringify(argv)}; cwd=${cwd}`,
  });

export const CONFIG_READ_TIMEOUT_MS = 60_000;
const NonEmptyStrings = z.array(
  z.string().refine((value) => value.trim().length > 0, "must not be empty"),
);
const VerifyConfig = z.strictObject({
  always: NonEmptyStrings.optional(),
});
const CheckConfig = z
  .strictObject({
    commands: NonEmptyStrings.optional(),
    timeout_ms: z.number().int().positive().max(10_000).optional(),
  })
  .refine(
    (check) => check.commands === undefined || check.timeout_ms !== undefined,
    {
      path: ["timeout_ms"],
      message: "required when check.commands is declared",
    },
  );
const RegenerablePaths = z.array(
  z
    .string()
    .min(1)
    .refine(
      (path) =>
        !path.startsWith("/") &&
        !path.includes("\\") &&
        path
          .replace(/\/$/u, "")
          .split("/")
          .every((part) => part !== "" && part !== "." && part !== ".."),
      "expected a literal repository-relative path without . or .. components",
    ),
);
const WorkspaceConfig = z.strictObject({
  ready: NonEmptyStrings.optional(),
  trunk: z.string().min(1).optional(),
  keep: NonEmptyStrings.optional(),
  regenerable: RegenerablePaths.optional(),
  unjudged_warn_hours: z.number().nonnegative().optional(),
});
const LocalWorkspaceConfig = z.strictObject({
  ready: NonEmptyStrings.optional(),
  keep: NonEmptyStrings.optional(),
});
/** Repository route override; the worker merges it over the user policy per key. */
const RepoRouteConfig = z.strictObject({
  allow: z
    .array(
      z.enum(["codex", "claude-api", "claude-session"], {
        error:
          'route "claude" was split: write "claude-api" or "claude-session"',
      }),
    )
    .min(1)
    .optional(),
  // Retired 2026-11-03: agx never substitutes a row when Jev cannot route.
  default: z
    .never({
      error:
        "route.default was removed: agx never substitutes a row when Jev cannot route; delete the key",
    })
    .optional(),
});
export type RepoRouteOverride = z.output<typeof RepoRouteConfig>;
/** The sandbox a worker run uses when no flag, ticket or continued run names one. */
const WorkerConfig = z.strictObject({
  sandbox: z.enum(["none", "read-only", "workspace-write"]).optional(),
  /** workspace-write workers may write their workspace's VCS stores (commit from inside the sandbox). */
  write_vcs_store: z.boolean().optional(),
  /** More directories a workspace-write worker may write: absolute, or `~/` for the home directory. */
  writable: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .refine((path) => isAbsolute(path) || path.startsWith("~/"), {
          message: "each worker.writable entry is absolute or starts with ~/",
        }),
    )
    .optional(),
});
export type RepositoryWorkerSandbox = NonNullable<
  z.output<typeof WorkerConfig>["sandbox"]
>;
const Config = z.strictObject({
  schema: z.literal(1),
  tickets: z.string().trim().min(1).optional(),
  ws: WorkspaceConfig.optional(),
  verify: VerifyConfig.optional(),
  check: CheckConfig.optional(),
  route: RepoRouteConfig.optional(),
  worker: WorkerConfig.optional(),
});
const ConfigEnvelope = z.record(z.string(), z.unknown());
const TomlDate = z.date();
const LocalConfig = z.strictObject({
  schema: z.literal(1),
  tickets: z.string().trim().min(1).optional(),
  ws: LocalWorkspaceConfig.optional(),
  verify: VerifyConfig.optional(),
  usehooks: z
    .strictObject({
      hooks: z.string().min(1),
      link_task: z.string().min(1),
      link_path: z.string().min(1),
      command: z.array(z.string()).min(1),
    })
    .optional(),
  root: z
    .string()
    .refine(isAbsolute, "root must be an absolute main-checkout path"),
});
/** Normalize BigInt parser output without rounding values outside JS's exact integer range. */
export function normalizeTomlIntegers(value: unknown): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (Array.isArray(value))
    return value.map((entry) => normalizeTomlIntegers(entry));
  if (
    value === null ||
    typeof value !== "object" ||
    TomlDate.safeParse(value).success
  )
    return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      normalizeTomlIntegers(entry),
    ]),
  );
}
const decodeToml = (text: string) =>
  parseToml(text).map((value) => normalizeTomlIntegers(value));
const failure = (message: string) =>
  Result.err(
    new ConfigInvalid({ message: message.replaceAll(/[\r\n]+/gu, " ") }),
  );
/** A file the configuration needs could not be read. */
const unreadable = (error: PathError) => failure(error.message);
const retired = (root: string) =>
  failure(
    `${join(root, ".agx.toml")} is retired; rename it: mv .agx.toml agx.toml (machine-local absolute paths go in $XDG_CONFIG_HOME/agx/repos/<name>.toml (default ~/.config/agx/repos/<name>.toml) with root = ${JSON.stringify(root)})`,
  );

// The lib types JSON.stringify as string; it returns undefined for undefined and functions.
const jsonIfAny = (value: unknown): string | undefined =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? `${item}n` : item,
  );
const configValue = (value: unknown): string =>
  jsonIfAny(value) ?? String(value);
const configIssueMessage = (error: z.ZodError): string =>
  error.issues
    .flatMap((issue) => {
      if (issue.code === "unrecognized_keys")
        return issue.keys.map(
          (key) => `${[...issue.path, key].map(String).join(".")}: unknown key`,
        );
      const path = issue.path.map(String).join(".");
      return [`${path === "" ? "config" : path}: ${issue.message}`];
    })
    .join("; ");
type Vcs = "jj" | "git" | "none";
type CommittedPolicy =
  | { text: string; revision: string; vcs: "jj" | "git" }
  | { text: undefined; revision: string | undefined; vcs: Vcs };
type ConfiguredPolicy = Extract<CommittedPolicy, { text: string }>;

async function configRefusal(
  root: string,
  policy: ConfiguredPolicy,
  reason: string,
): Promise<Result<never, ConfigFailure>> {
  const path = join(root, "agx.toml");
  let revision = policy.revision;
  if (policy.vcs === "jj") {
    const identity = await readCommand(
      [
        "jj",
        ...JJ_READ_ARGS,
        "log",
        "--no-graph",
        "-r",
        policy.revision,
        "-T",
        'bookmarks.join(", ") ++ " " ++ commit_id.short(8)',
      ],
      root,
    );
    revision =
      identity.isOk() && identity.value.trim() !== ""
        ? identity.value.trim()
        : `${policy.revision} (revision id unavailable)`;
  }
  const workingCopy = await onPathAsync(path, async () =>
    readFile(path, "utf8"),
  );
  let workingCopyNote =
    "; working copy could not be compared; only the committed revision is read";
  if (workingCopy.isOk()) {
    if (workingCopy.value.trimEnd() === policy.text) workingCopyNote = "";
    else
      workingCopyNote =
        "; working copy differs from this revision; working copy policy is not read";
  } else if (PathMissing.is(workingCopy.error))
    workingCopyNote =
      "; working copy differs from this revision; working copy policy is not read";
  return failure(`${path} at ${revision}${workingCopyNote}: ${reason}`);
}
type ResolvedAgxConfig = {
  root: string;
  policySource: string;
  tickets: string;
  ready: string[];
  trunk: string;
  trunkConfigured: boolean;
  keep: string[];
  regenerable: string[];
  unjudgedWarnHours: number;
  verifyAlways: string[];
  checkCommands: string[];
  checkTimeoutMs: number | undefined;
  /** L1 only: a machine-local file cannot widen what a repository's workers may touch. */
  workerSandbox: RepositoryWorkerSandbox | undefined;
  /** L1 only, like workerSandbox: the store of the worker's own workspace becomes writable. */
  workerWriteVcsStore: boolean;
  /** L1 only, like workerSandbox: absolute directories, `~/` expanded. */
  workerWritable: string[];
};
/** The layer that supplied a repository value: shipped default, L1 trunk agx.toml, or machine-local L2. */
export type ConfigLayer = "default" | "L1" | "L2";
export type RepositoryValueKey =
  | "tickets"
  | "ws.ready"
  | "ws.trunk"
  | "ws.regenerable"
  | "ws.unjudged_warn_hours"
  | "verify.always"
  | "check.commands"
  | "check.timeout_ms"
  | "route.allow"
  | "worker.sandbox"
  | "worker.write_vcs_store"
  | "worker.writable";
export type ResolvedAgxConfigWithProvenance = ResolvedAgxConfig & {
  policyRevision: string | undefined;
  workingCopyPolicyDiffers: boolean | undefined;
  /** The repository agx.toml [route] table, when it declares one. */
  repoRoute: RepoRouteOverride | undefined;
  /** Where each repository value came from; L2 wins over L1 over the default. */
  valueLayers: Readonly<Record<RepositoryValueKey, ConfigLayer>>;
  /** Each ws.keep entry with every layer that declares it (L1 first). */
  keepEntries: ReadonlyArray<{ value: string; layers: ConfigLayer[] }>;
  /** The L1 policy file the entries came from, when trunk (or the default workspace) supplies one. */
  l1Path: string | undefined;
  /** The L2 file selected by this repository's root, when one exists. */
  l2Path: string | undefined;
};
type CommittedRepositoryPolicy = ConfiguredPolicy & {
  kind: "committed";
  source: string;
};
type UntrackedPolicy = { kind: "untracked"; text: string; source: string };
type RepositoryPolicy = CommittedRepositoryPolicy | UntrackedPolicy;
const TRUNK_POLICY_SOURCE = "agx.toml (trunk)";
const UNTRACKED_POLICY_SOURCE =
  "agx.toml (untracked, default workspace; trunk has none)";

export async function readCommand(
  argv: string[],
  cwd: string,
  timeoutMs = CONFIG_READ_TIMEOUT_MS,
): Promise<Result<string, ConfigFailure>> {
  const once = async () => {
    const invocation = readonlyCommand(argv, cwd);
    const started = performance.now();
    const child = Bun.spawn(invocation.cmd, {
      cwd,
      env: invocation.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Allow the same lock-contention window as repository landing reads.
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return {
      exit,
      out,
      err,
      timedOut:
        child.signalCode === "SIGKILL" &&
        performance.now() - started >= timeoutMs,
    };
  };
  const result = await Result.tryPromise({
    try: async () => readPastWriters(once, ({ err }) => err),
    catch: (cause) =>
      new CommandNotStarted({
        command: argv.join(" "),
        message: errorMessage(cause),
        cause,
      }),
  });
  if (result.isErr()) return failure(result.error.message);
  if (result.value.timedOut)
    return Result.err(
      inspectionTimeout("CONFIG_READ_TIMEOUT_MS", timeoutMs, argv, cwd),
    );
  if (result.value.exit === 75)
    return Result.err(
      new InspectionUnavailable({
        message:
          result.value.err.trim() === ""
            ? `inspection unavailable; command=${JSON.stringify(argv)}; cwd=${cwd}; exit=75; no stderr`
            : result.value.err.trim().replaceAll(/[\r\n]+/gu, "; "),
      }),
    );
  if (result.value.exit === 0) return Result.ok(result.value.out.trimEnd());
  const reason =
    result.value.err.trim() === "" ? "no stderr" : result.value.err.trim();
  return failure(
    `config read ${JSON.stringify(argv)} in ${cwd} exited ${result.value.exit}: ${reason}`,
  );
}

async function committedPolicy(
  root: string,
  vcs: Vcs,
): Promise<Result<CommittedPolicy, ConfigFailure>> {
  if (vcs === "none")
    return Result.ok({ revision: undefined, text: undefined, vcs });
  let revision: string | undefined;
  if (vcs === "git") {
    const head = await readCommand(
      ["git", "--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"],
      root,
    );
    if (head.isErr() && InspectionUnavailable.is(head.error)) return head;
    if (head.isErr())
      return Result.ok({ revision: undefined, text: undefined, vcs });
    revision = head.value;
  } else {
    const selected = await readCommand(
      [
        "jj",
        ...JJ_READ_ARGS,
        "log",
        "--no-graph",
        "-r",
        "trunk()",
        "-T",
        'commit_id ++ "\\n"',
      ],
      root,
    );
    if (selected.isErr()) return selected;
    const revisions = selected.value.split("\n").filter(Boolean);
    if (revisions.length > 1)
      return failure("trunk() must resolve to exactly one policy revision");
    revision = revisions[0];
  }
  if (revision === undefined)
    return Result.ok({ revision, text: undefined, vcs });
  const names = async (rev: string) =>
    readCommand(
      vcs === "jj"
        ? [
            "jj",
            ...JJ_READ_ARGS,
            "file",
            "list",
            "-r",
            rev,
            ".agx.toml",
            "agx.toml",
          ]
        : [
            "git",
            "--no-optional-locks",
            "ls-tree",
            "--name-only",
            rev,
            "--",
            ".agx.toml",
            "agx.toml",
          ],
      root,
    );
  const inventory = await names(revision);
  if (inventory.isErr()) return inventory;
  if (inventory.value.split("\n").includes(".agx.toml")) return retired(root);
  if (!inventory.value.split("\n").includes("agx.toml"))
    return Result.ok({ revision, text: undefined, vcs });
  const text = await readCommand(
    vcs === "jj"
      ? ["jj", ...JJ_READ_ARGS, "file", "show", "-r", revision, "agx.toml"]
      : ["git", "--no-optional-locks", "show", revision + ":agx.toml"],
    root,
  );
  return text.isOk() ? Result.ok({ revision, text: text.value, vcs }) : text;
}

/** Read a default-workspace policy only when the working-copy tree does not track it. */
async function untrackedPolicy(
  root: string,
  vcs: Vcs,
): Promise<Result<UntrackedPolicy | undefined, ConfigFailure>> {
  if (vcs === "none") return Result.ok(undefined);
  const path = join(root, "agx.toml");
  const local = await onPathAsync(path, async () => readFile(path, "utf8"));
  if (local.isErr())
    return PathMissing.is(local.error)
      ? Result.ok(undefined)
      : unreadable(local.error);
  const tracked = await readCommand(
    vcs === "jj"
      ? [
          "jj",
          ...JJ_READ_ARGS,
          "file",
          "list",
          "-r",
          "@",
          "-T",
          'path ++ "\\n"',
        ]
      : [
          "git",
          "--no-optional-locks",
          "ls-files",
          "--cached",
          "--",
          "agx.toml",
        ],
    root,
  );
  if (tracked.isErr()) return tracked;
  if (tracked.value.split("\n").includes("agx.toml"))
    return Result.ok(undefined);
  return Result.ok({
    kind: "untracked",
    text: local.value,
    source: UNTRACKED_POLICY_SOURCE,
  });
}
/** Registered repositories are exactly the files in agx's machine-local L2 directory. */
export async function listAgxRepos(): Promise<
  Result<
    Array<{
      name: string;
      path: string;
      root: string;
      config: z.output<typeof LocalConfig>;
    }>,
    ConfigFailure
  >
> {
  const directory = join(
    process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"),
    "agx/repos",
  );
  const entries = await onPathAsync(directory, async () =>
    readdir(directory, { withFileTypes: true }),
  );
  if (entries.isErr())
    return PathMissing.is(entries.error)
      ? Result.ok([])
      : unreadable(entries.error);
  const repos: Array<{
    name: string;
    path: string;
    root: string;
    config: z.output<typeof LocalConfig>;
  }> = [];
  for (const entry of entries.value.toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (
      !entry.name.endsWith(".toml") ||
      (!entry.isFile() && !entry.isSymbolicLink())
    )
      continue;
    const path = join(directory, entry.name);
    const text = await onPathAsync(path, async () => readFile(path, "utf8"));
    if (text.isErr()) return unreadable(text.error);
    const raw = decodeToml(text.value);
    if (raw.isErr())
      return failure(`${path}: invalid TOML: ${raw.error.message}`);
    const parsed = LocalConfig.safeParse(raw.value);
    if (!parsed.success) {
      const split = parsed.error.issues.find((issue) =>
        issue.message.startsWith('route "claude" was split'),
      );
      return failure(`${path}: ${split?.message ?? parsed.error.message}`);
    }
    if (repos.some((repo) => repo.root === parsed.data.root))
      return failure(
        `${directory}: two files claim root ${parsed.data.root}; keep one repository override`,
      );
    repos.push({
      name: entry.name.slice(0, -5),
      path,
      root: parsed.data.root,
      config: parsed.data,
    });
  }
  return Result.ok(repos);
}

export type TicketRepoLookup =
  | { kind: "registered"; name: string; path: string; root: string }
  | {
      kind: "unregistered";
      examined: Array<{ path: string; tickets: string | undefined }>;
    };

const physicalOrResolved = async (path: string) => {
  const physical = await onPathAsync(path, async () => realpath(path));
  return physical.isOk() ? physical.value : resolve(path);
};

/**
 * The registered repository whose configured `tickets` directory contains `ticketPath`
 * (both compared by realpath). Two matching registrations refuse, naming their files;
 * no match reports every registration examined so the caller can name them.
 */
export async function registeredRepoForTicket(
  ticketPath: string,
): Promise<Result<TicketRepoLookup, ConfigFailure>> {
  const repos = await listAgxRepos();
  if (repos.isErr()) return repos;
  const ticket = await physicalOrResolved(ticketPath);
  const examined: Array<{ path: string; tickets: string | undefined }> = [];
  const matches: Array<{ name: string; path: string; root: string }> = [];
  for (const repo of repos.value) {
    const declared = repo.config.tickets;
    examined.push({ path: repo.path, tickets: declared });
    if (declared === undefined) continue;
    const directory = await physicalOrResolved(
      resolve(
        repo.root,
        declared.startsWith("~/")
          ? join(homedir(), declared.slice(2))
          : declared,
      ),
    );
    const rel = relative(directory, ticket);
    if (
      rel === "" ||
      (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
    )
      matches.push({ name: repo.name, path: repo.path, root: repo.root });
  }
  const [only, ...others] = matches;
  if (only === undefined) return Result.ok({ kind: "unregistered", examined });
  if (others.length > 0)
    return failure(
      `ticket ${ticketPath} is inside the tickets directory of more than one registered repository: ${matches.map((match) => match.path).join(", ")}; keep one registration per tickets directory`,
    );
  return Result.ok({ kind: "registered", ...only });
}

async function localConfig(
  root: string,
): Promise<
  Result<
    { config: z.output<typeof LocalConfig>; path: string } | undefined,
    ConfigFailure
  >
> {
  const repos = await listAgxRepos();
  if (repos.isErr()) return repos;
  const repo = repos.value.find((entry) => entry.root === root);
  return Result.ok(
    repo === undefined ? undefined : { config: repo.config, path: repo.path },
  );
}

async function resolveConfig(
  repoRoot: string,
  options: { vcs?: Vcs },
): Promise<Result<ResolvedAgxConfigWithProvenance, ConfigFailure>> {
  const workspace = await realpath(repoRoot);
  const vcs =
    options.vcs ??
    ((await lstat(join(workspace, ".jj")).catch(() => null)) !== null
      ? "jj"
      : "git");
  let root = workspace;
  if (vcs === "jj") {
    const main = await readCommand(
      ["jj", ...JJ_READ_ARGS, "workspace", "root", "--name", "default"],
      workspace,
    );
    if (main.isErr()) return main;
    root = await realpath(main.value);
  }
  const committed = await committedPolicy(root, vcs);
  if (committed.isErr()) return committed;
  let workingCopyPolicyDiffers: boolean | undefined;
  if (committed.value.revision !== undefined) {
    const workingCopyPolicy = await onPathAsync(
      join(root, "agx.toml"),
      async () => readFile(join(root, "agx.toml"), "utf8"),
    );
    if (workingCopyPolicy.isOk())
      workingCopyPolicyDiffers =
        committed.value.text === undefined ||
        workingCopyPolicy.value.trimEnd() !== committed.value.text;
    else if (PathMissing.is(workingCopyPolicy.error))
      workingCopyPolicyDiffers = committed.value.text !== undefined;
    else
      return failure(
        `${join(root, "agx.toml")}: cannot compare working-copy policy: ${workingCopyPolicy.error.message}`,
      );
  }
  let policy: RepositoryPolicy | undefined;
  if (committed.value.text !== undefined)
    policy = {
      ...committed.value,
      kind: "committed",
      source: TRUNK_POLICY_SOURCE,
    };
  else {
    const localPolicy = await untrackedPolicy(root, vcs);
    if (localPolicy.isErr()) return localPolicy;
    policy = localPolicy.value;
  }
  const policySource =
    policy?.source ??
    (vcs === "none"
      ? "built-in defaults (no VCS)"
      : "built-in defaults (trunk has no agx.toml)");
  let tickets = ".agents/tickets";
  let ready: string[] = [];
  let trunk = "trunk()";
  let trunkConfigured = false;
  let keep: string[] = [];
  let regenerable: string[] = [];
  let unjudgedWarnHours = 24;
  let verifyAlways: string[] = [];
  let checkCommands: string[] = [];
  let checkTimeoutMs: number | undefined;
  let repoRoute: RepoRouteOverride | undefined;
  let workerSandbox: RepositoryWorkerSandbox | undefined;
  let workerWriteVcsStore = false;
  let workerWritable: string[] = [];
  const l1Declared = new Set<RepositoryValueKey>();
  let l1Keep: string[] = [];
  if (policy !== undefined) {
    const text = policy.text;
    const refuse = async (
      reason: string,
    ): Promise<Result<never, ConfigFailure>> =>
      policy.kind === "committed"
        ? configRefusal(root, policy, reason)
        : failure(`${join(root, "agx.toml")} (${policy.source}): ${reason}`);
    const decoded = decodeToml(text);
    if (decoded.isErr())
      return refuse(`invalid TOML: ${decoded.error.message}`);
    const envelope = ConfigEnvelope.safeParse(decoded.value);
    if (!envelope.success) return refuse(configIssueMessage(envelope.error));
    if (!Object.hasOwn(envelope.data, "schema"))
      return refuse("missing required schema; expected schema = 1");
    const schema = z.literal(1).safeParse(envelope.data["schema"]);
    if (!schema.success)
      return refuse(
        `unsupported schema ${configValue(envelope.data["schema"])}; expected schema = 1`,
      );
    const parsed = Config.safeParse(envelope.data);
    if (!parsed.success) return refuse(configIssueMessage(parsed.error));
    const declared = parsed.data.tickets;
    if (
      declared !== undefined &&
      (isAbsolute(declared) ||
        win32.isAbsolute(declared) ||
        declared.startsWith("~/"))
    )
      return refuse(
        `tickets must be relative; move absolute paths into $XDG_CONFIG_HOME/agx/repos/<name>.toml (default ~/.config/agx/repos/<name>.toml) with root = ${JSON.stringify(root)}`,
      );
    tickets = declared ?? tickets;
    ready = parsed.data.ws?.ready ?? ready;
    trunk = parsed.data.ws?.trunk ?? trunk;
    trunkConfigured = parsed.data.ws?.trunk !== undefined;
    keep = parsed.data.ws?.keep ?? keep;
    regenerable = parsed.data.ws?.regenerable ?? regenerable;
    unjudgedWarnHours =
      parsed.data.ws?.unjudged_warn_hours ?? unjudgedWarnHours;
    verifyAlways = parsed.data.verify?.always ?? verifyAlways;
    checkCommands = parsed.data.check?.commands ?? checkCommands;
    checkTimeoutMs = parsed.data.check?.timeout_ms;
    repoRoute = parsed.data.route;
    workerSandbox = parsed.data.worker?.sandbox;
    workerWriteVcsStore = parsed.data.worker?.write_vcs_store ?? false;
    workerWritable = (parsed.data.worker?.writable ?? []).map((path) =>
      path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path),
    );
    l1Keep = parsed.data.ws?.keep ?? [];
    const declaredByL1: Array<[RepositoryValueKey, boolean]> = [
      ["tickets", declared !== undefined],
      ["ws.ready", parsed.data.ws?.ready !== undefined],
      ["ws.trunk", parsed.data.ws?.trunk !== undefined],
      ["ws.regenerable", parsed.data.ws?.regenerable !== undefined],
      [
        "ws.unjudged_warn_hours",
        parsed.data.ws?.unjudged_warn_hours !== undefined,
      ],
      ["verify.always", parsed.data.verify?.always !== undefined],
      ["check.commands", parsed.data.check?.commands !== undefined],
      ["check.timeout_ms", parsed.data.check?.timeout_ms !== undefined],
      ["route.allow", parsed.data.route?.allow !== undefined],
      ["worker.sandbox", parsed.data.worker?.sandbox !== undefined],
      [
        "worker.write_vcs_store",
        parsed.data.worker?.write_vcs_store !== undefined,
      ],
      ["worker.writable", parsed.data.worker?.writable !== undefined],
    ];
    for (const [key] of declaredByL1.filter(([, isDeclared]) => isDeclared))
      l1Declared.add(key);
  }
  const local = await localConfig(root);
  if (local.isErr()) return local;
  const l2 = local.value?.config;
  const layerOf = (key: RepositoryValueKey, l2Wins: boolean): ConfigLayer => {
    if (l2Wins) return "L2";
    return l1Declared.has(key) ? "L1" : "default";
  };
  const valueLayers: Record<RepositoryValueKey, ConfigLayer> = {
    tickets: layerOf("tickets", l2?.tickets !== undefined),
    "ws.ready": layerOf("ws.ready", l2?.ws?.ready !== undefined),
    "ws.trunk": layerOf("ws.trunk", false),
    "ws.regenerable": layerOf("ws.regenerable", false),
    "ws.unjudged_warn_hours": layerOf("ws.unjudged_warn_hours", false),
    "verify.always": layerOf("verify.always", l2?.verify?.always !== undefined),
    "check.commands": layerOf("check.commands", false),
    "check.timeout_ms": layerOf("check.timeout_ms", false),
    "route.allow": layerOf("route.allow", false),
    "worker.sandbox": layerOf("worker.sandbox", false),
    "worker.write_vcs_store": layerOf("worker.write_vcs_store", false),
    "worker.writable": layerOf("worker.writable", false),
  };
  tickets = l2?.tickets ?? tickets;
  ready = l2?.ws?.ready ?? ready;
  const l2Keep = l2?.ws?.keep ?? [];
  keep = [...new Set([...keep, ...l2Keep])];
  const keepEntries = keep.map((value) => ({
    value,
    layers: [
      ...(l1Keep.includes(value) ? (["L1"] as const) : []),
      ...(l2Keep.includes(value) ? (["L2"] as const) : []),
    ],
  }));
  verifyAlways = l2?.verify?.always ?? verifyAlways;
  return Result.ok({
    root,
    policySource,
    tickets: resolve(
      root,
      tickets.startsWith("~/") ? join(homedir(), tickets.slice(2)) : tickets,
    ),
    ready,
    trunk,
    trunkConfigured,
    keep,
    regenerable,
    unjudgedWarnHours,
    verifyAlways,
    checkCommands,
    checkTimeoutMs,
    workerSandbox,
    workerWriteVcsStore,
    workerWritable,
    policyRevision: committed.value.revision,
    workingCopyPolicyDiffers,
    repoRoute,
    valueLayers,
    keepEntries,
    l1Path: policy === undefined ? undefined : join(root, "agx.toml"),
    l2Path: local.value?.path,
  });
}

/** L1 is immutable trunk policy; XDG L2 is selected by the real main-checkout root. */
export async function resolveAgxConfig(
  repoRoot: string,
  options: { vcs?: Vcs } = {},
): Promise<Result<ResolvedAgxConfig, ConfigFailure>> {
  const result = await resolveAgxConfigWithProvenance(repoRoot, options);
  if (result.isErr()) return result;
  const config = result.value;
  return Result.ok({
    root: config.root,
    policySource: config.policySource,
    tickets: config.tickets,
    ready: config.ready,
    trunk: config.trunk,
    trunkConfigured: config.trunkConfigured,
    keep: config.keep,
    regenerable: config.regenerable,
    unjudgedWarnHours: config.unjudgedWarnHours,
    verifyAlways: config.verifyAlways,
    checkCommands: config.checkCommands,
    checkTimeoutMs: config.checkTimeoutMs,
    workerSandbox: config.workerSandbox,
    workerWriteVcsStore: config.workerWriteVcsStore,
    workerWritable: config.workerWritable,
  });
}

/** Return the committed policy source so callers can explain workspace readiness decisions. */
export async function resolveAgxConfigWithProvenance(
  repoRoot: string,
  options: { vcs?: Vcs } = {},
): Promise<Result<ResolvedAgxConfigWithProvenance, ConfigFailure>> {
  const result = await onPathAsync(repoRoot, async () =>
    resolveConfig(repoRoot, options),
  );
  return result.isOk()
    ? result.value
    : failure(
        `${repoRoot}: cannot resolve agx configuration: ${result.error.message}`,
      );
}

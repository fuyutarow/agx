import { readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

const text = async (path: string) => readFile(path, "utf8").catch(() => null);
const canonical = async (path: string) =>
  realpath(path).catch(() => resolve(path));
const inside = (root: string, path: string) => {
  const tail = relative(root, path);
  return (
    tail === "" ||
    (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`))
  );
};

async function directoryStores(directory: string): Promise<string[]> {
  const dotGit = join(directory, ".git");
  const jj = join(directory, ".jj", "repo");
  const gitStat = await stat(dotGit).catch(() => null);
  const jjStat = await stat(jj).catch(() => null);
  const paths: string[] = [];
  if (gitStat !== null) {
    const pointer = /^gitdir:\s*(.+)$/mu
      .exec((await text(dotGit)) ?? "")?.[1]
      ?.trim();
    const gitDir = await canonical(
      pointer === undefined ? dotGit : resolve(directory, pointer),
    );
    paths.push(gitDir);
    const common = (await text(join(gitDir, "commondir")))?.trim();
    if (common !== undefined)
      paths.push(await canonical(resolve(gitDir, common)));
  }
  if (jjStat !== null) {
    const pointer = jjStat.isFile() ? (await text(jj))?.trim() : undefined;
    const repo = await canonical(
      pointer === undefined ? jj : resolve(dirname(jj), pointer),
    );
    paths.push(repo);
    // A git-backed jj repo writes the git directory its store names on every commit (git export).
    const gitTarget = (await text(join(repo, "store", "git_target")))?.trim();
    if (gitTarget !== undefined && gitTarget !== "")
      paths.push(await canonical(resolve(repo, "store", gitTarget)));
  }
  return [...new Set(paths)];
}

/** Filesystem pointers only: never run VCS commands or declared tools. */
async function stores(cwd: string): Promise<string[]> {
  let directory = cwd;
  while (true) {
    const found = await directoryStores(directory);
    if (found.length > 0) return found;
    const parent = dirname(directory);
    if (parent === directory) return [];
    directory = parent;
  }
}

/** The VCS stores a workspace-write worker in `cwd` writes when it commits and that lie outside `cwd`. */
export async function externalVcsStores(cwd: string): Promise<string[]> {
  const root = await canonical(cwd);
  return (await stores(root)).filter((path) => !inside(root, path));
}

type VerifyEntry = Readonly<{ command: string; source: string }>;

const verificationEntries = (
  verify: readonly string[],
  always: readonly string[],
): VerifyEntry[] => [
  ...verify.map((command, index) => ({ command, source: `verify[${index}]` })),
  ...always.map((command, index) => ({
    command,
    source: `[verify].always[${index}]`,
  })),
];

function vcsRefusals(
  entries: readonly VerifyEntry[],
  storePaths: readonly string[],
  root: string,
  sandbox: string,
  writeVcsStore: boolean,
): string[] {
  return entries.flatMap(({ command, source }) => {
    const mutation = mutatingVcsCommand(command);
    if (mutation === undefined) return [];
    return storePaths
      .filter(
        (store) =>
          !(
            sandbox === "workspace-write" &&
            (writeVcsStore || inside(root, store))
          ),
      )
      .map(
        (store) =>
          `sandbox contract: ${source} command=${JSON.stringify(command)} (${mutation}) cannot write VCS store=${JSON.stringify(store)} under requested sandbox=${sandbox}; worker should leave edits for the dispatcher to commit, or the repository declares [worker] write_vcs_store = true in agx.toml (workspace-write), or the operator must explicitly choose --sandbox none`,
      );
  });
}

const shellCommands = (source: string): string[][] => {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const pushWord = () => {
    if (word !== "") words.push(word);
    word = "";
  };
  const pushCommand = () => {
    pushWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character === undefined) continue;
    if (escaped) {
      word += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined && character === quote) {
      quote = undefined;
      continue;
    }
    if (quote !== undefined) {
      word += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (
      character === ";" ||
      character === "|" ||
      character === "&" ||
      character === "\n" ||
      character === "("
    ) {
      pushCommand();
      index += Number(
        (character === "|" || character === "&") &&
          source[index + 1] === character,
      );
      continue;
    }
    if (character === ")") {
      pushCommand();
      continue;
    }
    if (/\s/u.test(character)) {
      pushWord();
      continue;
    }
    word += character;
  }
  pushCommand();
  return commands;
};

const wrappers = new Set([
  "command",
  "env",
  "exec",
  "nice",
  "nohup",
  "sudo",
  "time",
]);
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u;

function skipEnvOptions(words: readonly string[], start: number): number {
  let index = start;
  while (words[index]?.startsWith("-") === true) {
    const option = words[index];
    index++;
    if (option === "-u" || option === "--unset" || option === "-C") index++;
  }
  while (assignment.test(words[index] ?? "")) index++;
  return index;
}

function commandIndex(words: readonly string[]): number {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) return index;
    if (assignment.test(word) || word === "!") {
      index++;
      continue;
    }
    if (!wrappers.has(word)) return index;
    index++;
    if (word === "env") index = skipEnvOptions(words, index);
  }
  return index;
}

const gitMutations = new Set([
  "add",
  "am",
  "apply",
  "bisect",
  "checkout",
  "clean",
  "clone",
  "commit",
  "fetch",
  "gc",
  "init",
  "merge",
  "mv",
  "pull",
  "push",
  "rebase",
  "repack",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "update-index",
  "update-ref",
  "write-tree",
]);
const jjMutations = new Set([
  "abandon",
  "commit",
  "describe",
  "duplicate",
  "edit",
  "new",
  "rebase",
  "restore",
  "resolve",
  "squash",
  "split",
  "undo",
  "unsquash",
]);
const gitGlobalOptionsWithValues = new Set([
  "-C",
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);
const jjGlobalOptionsWithValues = new Set([
  "-R",
  "--at-operation",
  "--color",
  "--config",
  "--config-file",
  "--config-toml",
  "--repository",
]);

function subcommandIndex(
  words: readonly string[],
  start: number,
  optionsWithValues: ReadonlySet<string>,
): number {
  let index = start;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) return index;
    if (optionsWithValues.has(word)) {
      index += 2;
      continue;
    }
    if (word.startsWith("--") && word.includes("=")) {
      index++;
      continue;
    }
    if (word.startsWith("-")) {
      index++;
      continue;
    }
    return index;
  }
  return index;
}

function mutatingJjCommand(
  words: readonly string[],
  verbIndex: number,
  verb: string,
): string | undefined {
  if (jjMutations.has(verb)) return `jj ${verb}`;
  const action = words[verbIndex + 1];
  if (
    verb === "bookmark" &&
    [
      "create",
      "delete",
      "forget",
      "move",
      "rename",
      "set",
      "track",
      "untrack",
    ].includes(action ?? "")
  )
    return `jj bookmark ${action}`;
  if (
    verb === "workspace" &&
    ["add", "forget", "rename", "update-stale"].includes(action ?? "")
  )
    return `jj workspace ${action}`;
  if (
    verb === "git" &&
    ["clone", "export", "fetch", "import", "init", "push"].includes(
      action ?? "",
    )
  )
    return `jj git ${action}`;
  if (verb === "op" && ["abandon", "restore"].includes(action ?? ""))
    return `jj op ${action}`;
  if (
    verb === "config" &&
    ["set", "unset", "unset-all", "edit"].includes(action ?? "")
  )
    return `jj config ${action}`;
  return undefined;
}

function mutatingGitCommand(
  words: readonly string[],
  verbIndex: number,
  verb: string,
): string | undefined {
  if (gitMutations.has(verb)) return `git ${verb}`;
  const args = words.slice(verbIndex + 1);
  const action = words[verbIndex + 1];
  if (
    verb === "branch" &&
    (args.some((argument) => !argument.startsWith("-")) ||
      args.some((argument) =>
        ["-c", "-C", "-d", "-D", "-m", "-M"].includes(argument),
      ))
  )
    return "git branch";
  if (
    verb === "tag" &&
    (args.some((argument) => !argument.startsWith("-")) ||
      args.some((argument) =>
        ["-d", "-a", "-f", "-s", "-u"].includes(argument),
      ))
  )
    return "git tag";
  if (
    verb === "worktree" &&
    ["add", "lock", "move", "prune", "remove", "repair", "unlock"].includes(
      action ?? "",
    )
  )
    return `git worktree ${action}`;
  if (
    verb === "remote" &&
    [
      "add",
      "remove",
      "rename",
      "set-head",
      "set-branches",
      "set-url",
      "update",
    ].includes(action ?? "")
  )
    return `git remote ${action}`;
  if (
    verb === "submodule" &&
    [
      "add",
      "absorbgitdirs",
      "deinit",
      "set-branch",
      "set-url",
      "update",
    ].includes(action ?? "")
  )
    return `git submodule ${action}`;
  if (verb === "reflog" && ["delete", "expire"].includes(action ?? ""))
    return `git reflog ${action}`;
  if (
    verb === "maintenance" &&
    ["register", "run", "start", "stop", "unregister"].includes(action ?? "")
  )
    return `git maintenance ${action}`;
  if (
    verb === "config" &&
    (args.some((argument) =>
      [
        "--add",
        "--edit",
        "--replace-all",
        "--remove-section",
        "--rename-section",
        "--unset",
        "--unset-all",
      ].includes(argument),
    ) ||
      args.filter((argument) => !argument.startsWith("-")).length > 1)
  )
    return "git config";
  if (verb === "symbolic-ref" && words.length > verbIndex + 2)
    return "git symbolic-ref";
  return undefined;
}

function mutatingVcsWords(words: readonly string[]): string | undefined {
  const start = commandIndex(words);
  const executable = words[start];
  if (executable === undefined) return undefined;
  const vcs = basename(executable);
  if (vcs !== "git" && vcs !== "jj") return undefined;
  const verbIndex = subcommandIndex(
    words,
    start + 1,
    vcs === "git" ? gitGlobalOptionsWithValues : jjGlobalOptionsWithValues,
  );
  const verb = words[verbIndex];
  if (verb === undefined) return undefined;
  return vcs === "git"
    ? mutatingGitCommand(words, verbIndex, verb)
    : mutatingJjCommand(words, verbIndex, verb);
}

function mutatingVcsCommand(command: string): string | undefined {
  for (const words of shellCommands(command)) {
    const mutation = mutatingVcsWords(words);
    if (mutation !== undefined) return mutation;
  }
  return undefined;
}

export async function inspectSandboxNeeds(
  cwd: string,
  sandbox: string,
  writes: readonly string[],
  verify: readonly string[],
  always: readonly string[] = [],
  options: { writeVcsStore?: boolean } = {},
): Promise<{ warnings: string[]; refusals: string[] }> {
  if (sandbox === "none") return { warnings: [], refusals: [] };
  const writeVcsStore = options.writeVcsStore === true;
  const warnings: string[] = [];
  const warn = (capability: string, evidence: string, also = "") =>
    warnings.push(
      `WARN sandbox capability=${capability}; requested=${sandbox}; evidence=${JSON.stringify(evidence)}; allows=none (--sandbox none, unsandboxed)${also}; sandbox unchanged`,
    );
  const entries = verificationEntries(verify, always);
  const runDirRefusals =
    sandbox === "read-only"
      ? entries
          .filter(({ command }) => command.includes("AGX_RUN_DIR"))
          .map(
            ({ command, source }) =>
              `sandbox contract: ${source} command=${JSON.stringify(command)} names AGX_RUN_DIR, which a read-only worker cannot write; repair: remove the dependency on worker-written run files or choose workspace-write`,
          )
      : [];
  for (const { command, source } of entries) {
    if (
      /\b(?:systemctl|systemd-run)\b[^\n;&|]*\s--user\b/u.test(command) ||
      /\bagent-resource-run\b/u.test(command)
    )
      warn("user-systemd-bus", `${source}: ${command}`);
  }
  const root = await canonical(cwd);
  const allStores = await stores(root);
  const external = allStores.filter((path) => !inside(root, path));
  const evidence = [
    ...writes.map((glob, index) => `writes[${index}]: ${glob}`),
    ...entries
      .filter(({ command }) => /\b(?:git|jj)\b/u.test(command))
      .map(({ command, source }) => `${source}: ${command}`),
  ];
  const storeWritable = sandbox === "workspace-write" && writeVcsStore;
  for (const store of storeWritable ? [] : external)
    warn(
      "external-vcs-store-write",
      `workspace VCS store=${store}; ${evidence.length === 0 ? "writes=[] (VCS mutation may require store writes)" : evidence.join("; ")}`,
      sandbox === "workspace-write"
        ? " or agx.toml [worker] write_vcs_store = true (workspace-write)"
        : "",
    );
  return {
    warnings,
    refusals: [
      ...runDirRefusals,
      ...vcsRefusals(entries, allStores, root, sandbox, writeVcsStore),
    ],
  };
}

export async function sandboxNeeds(
  cwd: string,
  sandbox: string,
  writes: readonly string[],
  verify: readonly string[],
  always: readonly string[] = [],
): Promise<string[]> {
  return (await inspectSandboxNeeds(cwd, sandbox, writes, verify, always))
    .warnings;
}

const STORE_PATH = /workspace VCS store=([^;"]+)/u;

/** Each distinct WARN once; WARNs differing only in the VCS store path become one line naming every path. */
export function mergeWarnings(warns: readonly string[]): string[] {
  const merged: { line: string; paths: string[] }[] = [];
  const byKey = new Map<string, { line: string; paths: string[] }>();
  for (const line of warns) {
    const path = STORE_PATH.exec(line)?.[1];
    const key = path === undefined ? line : line.replace(STORE_PATH, "STORE");
    const seen = byKey.get(key);
    if (seen === undefined) {
      const entry = { line, paths: path === undefined ? [] : [path] };
      byKey.set(key, entry);
      merged.push(entry);
    } else if (path !== undefined && !seen.paths.includes(path))
      seen.paths.push(path);
  }
  return merged.map(({ line, paths }) =>
    paths.length < 2
      ? line
      : line.replace(STORE_PATH, `workspace VCS stores=${paths.join(", ")}`),
  );
}

/**
 * Compose a refused dispatch's stderr: line 1 is the refusal (every non-WARN
 * line of the failures and of the check's stderr, in order); WARN lines follow,
 * one per distinct warning. Undefined when nothing refuses.
 */
export function composePreflightRefusal(input: {
  tree: string;
  checkCode: number;
  checkErr: string;
  failures: readonly string[];
}): string | undefined {
  if (input.failures.length === 0 && input.checkCode === 0) return undefined;
  const lines = input.checkErr
    .split(/[\r\n]+/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const reasons = [
    ...input.failures,
    ...lines.filter((line) => !line.startsWith("WARN ")),
  ];
  const warns = mergeWarnings(lines.filter((line) => line.startsWith("WARN ")));
  const head = `${reasons.length === 0 ? "no stderr" : reasons.join("; ")}; preflight failed ${input.tree}; check=worker-check expected=0 observed=${input.checkCode}; check exit=${input.checkCode}`;
  return `${[head, ...warns].join("\n")}\n`;
}

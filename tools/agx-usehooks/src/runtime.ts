import { leave } from "@agx/shared/leave.ts";
import { Result, TaggedError } from "better-result";
import { errorMessage } from "@agx/shared/system.ts";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";

const Payload = z.looseObject({
  session_id: z.string().optional(),
  cwd: z.string().min(1).optional(),
  hook_event_name: z.enum(["UserPromptSubmit", "Stop"]).optional(),
  prompt: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
  last_assistant_message: z.string().optional(),
});
export type HookPayload = z.output<typeof Payload>;
export type HookContext = {
  repoRoot: string;
  cwd: string;
  payload: HookPayload;
};
export type HookResult = string | false | null | undefined;
type Callback = (
  ctx: HookContext,
) => HookResult | HookResult[] | Promise<HookResult | HookResult[]>;
const BUDGET_MS = 3_000;

function repoRoot(cwd: string): string {
  let dir = resolve(cwd);
  while (!existsSync(join(dir, ".git")) && !existsSync(join(dir, ".jj"))) {
    const parent = dirname(dir);
    if (parent === dir) return resolve(cwd);
    dir = parent;
  }
  return dir;
}

export type HookOptions = { namespace?: string; slug?: string };

function message(namespace: string, slug: string, text: string): string {
  const prefix = `[${namespace}:${slug}] `;
  return text.startsWith(prefix) ? text : `${prefix}${text}`;
}

function failure(namespace: string, slug: string, reason: string): void {
  process.stderr.write(
    `${message(namespace, slug, reason.replaceAll(/\s+/gu, " "))}\n`,
  );
}

function defaultNamespace(cwd: string): string {
  const name = basename(repoRoot(cwd))
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  let project = name === "" ? "project" : name;
  if (/^[0-9]/u.test(project)) project = `project-${project}`;
  return project;
}

/** The hook has nothing to say to the agent this time; the reason goes to stderr and the prompt continues. */
class HookSkipped extends TaggedError("HookSkipped")<{
  message: string;
}> {}

const failOpen = (reason: string) =>
  Result.err(new HookSkipped({ message: reason }));

async function run(
  event: "UserPromptSubmit" | "Stop",
  fn: Callback,
  options?: string | HookOptions,
): Promise<void> {
  const { slug, namespace } =
    typeof options === "string" ? { slug: options } : (options ?? {});
  const valid = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
  let effectiveNamespace = defaultNamespace(process.cwd());
  const eventSlug = event === "Stop" ? "stop" : "prompt";
  const effectiveSlug =
    slug !== undefined && valid.test(slug) ? slug : eventSlug;
  if (
    (slug !== undefined && !valid.test(slug)) ||
    (namespace !== undefined && !valid.test(namespace))
  ) {
    failure(
      effectiveNamespace,
      effectiveSlug,
      "hook namespace and slug must be kebab-case; fail open",
    );
    process.exit(0);
  }
  effectiveNamespace = namespace ?? effectiveNamespace;
  const started = performance.now();
  const timer = setTimeout(() => {
    failure(
      effectiveNamespace,
      effectiveSlug,
      "3 s budget exceeded; fail open",
    );
    process.exit(0);
  }, BUDGET_MS);
  const result = await Result.tryPromise({
    try: async () => {
      const parsed = jsonOf(Payload).safeParse(await Bun.stdin.text());
      if (!parsed.success) return failOpen("invalid hook payload; fail open");
      const cwd = resolve(parsed.data.cwd ?? process.cwd());
      effectiveNamespace = namespace ?? defaultNamespace(cwd);
      if (
        parsed.data.hook_event_name !== undefined &&
        parsed.data.hook_event_name !== event
      )
        return failOpen("wrong hook event; fail open");
      const value = await fn({
        cwd,
        repoRoot: repoRoot(cwd),
        payload: parsed.data,
      });
      const strings = (Array.isArray(value) ? value : [value]).filter(
        (entry) => typeof entry === "string" && entry !== "",
      );
      const text = strings.join("\n");
      if (performance.now() - started >= BUDGET_MS)
        return failOpen("3 s budget exceeded; fail open");
      if (
        text === "" ||
        (event === "Stop" && parsed.data.stop_hook_active === true)
      )
        return Result.ok(null);
      return Result.ok(
        event === "Stop"
          ? {
              decision: "block",
              reason: message(effectiveNamespace, effectiveSlug, text),
            }
          : {
              hookSpecificOutput: {
                hookEventName: event,
                additionalContext: message(
                  effectiveNamespace,
                  effectiveSlug,
                  text,
                ),
              },
            },
      );
    },
    catch: (cause) => new HookSkipped({ message: errorMessage(cause) }),
  });
  clearTimeout(timer);
  const block = result.andThen((inner) => inner);
  if (block.isErr())
    failure(effectiveNamespace, effectiveSlug, block.error.message);
  else if (block.value !== null)
    process.stdout.write(`${JSON.stringify(block.value)}\n`);
  await leave(0);
}

/** Read stdin, call project code, and emit one additionalContext block; exits 0. */
export async function onPrompt(
  fn: Callback,
  options?: string | HookOptions,
): Promise<void> {
  return run("UserPromptSubmit", fn, options);
}
/** Read stdin and block once with project reasons; exits 0, including on failure. */
export async function onStop(
  fn: Callback,
  options?: string | HookOptions,
): Promise<void> {
  return run("Stop", fn, options);
}

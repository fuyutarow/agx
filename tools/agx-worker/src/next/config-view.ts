import { onPathAsync } from "@agx/shared/system.ts";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  InspectionUnavailable,
  resolveAgxConfigWithProvenance,
  type RepositoryValueKey,
  type ConfigLayer,
  type ResolvedAgxConfigWithProvenance,
} from "@agx/shared/agx-config.ts";
import { loadRoster, type LoadedRoster } from "#src/roster/index.ts";
import { workerEnvironment } from "#src/workers/environment.ts";
import {
  claudeCredentialDetails,
  creditsMarkerStatus,
} from "#src/workers/claude-credential.ts";

type Entry = { value: unknown; source: string };
type KeepEntry = { value: string; source: string; layers: ConfigLayer[] };
type Loaded = LoadedRoster;

const oneLine = (text: string): string => text.replaceAll(/[\r\n]+/gu, " ");

/** `default`, `L1 <trunk agx.toml>` or `L2 <machine-local file>`. */
function layerSource(
  layer: ConfigLayer,
  config: ResolvedAgxConfigWithProvenance,
): string {
  if (layer === "L1") return `L1 ${config.l1Path ?? "agx.toml"}`;
  if (layer === "L2") return `L2 ${config.l2Path ?? "repos/*.toml"}`;
  return "default";
}

function repositorySection(config: ResolvedAgxConfigWithProvenance) {
  const entry = (key: RepositoryValueKey, value: unknown): Entry => ({
    value,
    source: layerSource(config.valueLayers[key], config),
  });
  const values: Record<string, Entry> = {
    tickets: entry("tickets", config.tickets),
    "ws.ready": entry("ws.ready", config.ready),
    "ws.trunk": entry("ws.trunk", config.trunk),
    "ws.regenerable": entry("ws.regenerable", config.regenerable),
    "ws.unjudged_warn_hours": entry(
      "ws.unjudged_warn_hours",
      config.unjudgedWarnHours,
    ),
    "verify.always": entry("verify.always", config.verifyAlways),
    "check.commands": entry("check.commands", config.checkCommands),
    "check.timeout_ms": entry(
      "check.timeout_ms",
      config.checkTimeoutMs ?? null,
    ),
    // null: no repository override, so the user policy (L3) decides the routes.
    "route.allow": entry("route.allow", config.repoRoute?.allow ?? null),
    // null: the repository names no default, so a run without a flag, a ticket value or a
    // continued run uses workspace-write.
    "worker.sandbox": entry("worker.sandbox", config.workerSandbox ?? null),
    "worker.write_vcs_store": entry(
      "worker.write_vcs_store",
      config.workerWriteVcsStore,
    ),
    "worker.writable": entry("worker.writable", config.workerWritable),
  };
  const keep: KeepEntry[] = config.keepEntries.map((item) => ({
    value: item.value,
    layers: item.layers,
    source: item.layers.map((layer) => layerSource(layer, config)).join(" + "),
  }));
  return {
    root: config.root,
    policy_source: config.policySource,
    policy_revision: config.policyRevision ?? null,
    working_copy_policy_differs: config.workingCopyPolicyDiffers ?? null,
    l1_path: config.l1Path ?? null,
    l2_path: config.l2Path ?? null,
    values,
    "ws.keep": { entries: keep },
  };
}

function routingSection(
  loaded: Loaded,
  config: ResolvedAgxConfigWithProvenance,
) {
  const source =
    config.valueLayers["route.allow"] === "L1"
      ? layerSource("L1", config)
      : loaded.policy.source;
  return {
    policy: loaded.policy,
    auto: loaded.roster.auto,
    claude_run: loaded.roster.claude_run,
    values: Object.fromEntries(
      loaded.roster.auto.routes.map((route) => [
        route,
        { value: "allowed", source },
      ]),
    ),
  };
}

/** The credential a dispatch would pick; the key itself is resolved into a throwaway copy and dropped. */
function credentialSection(apiAllowed: boolean) {
  const details = apiAllowed
    ? claudeCredentialDetails(workerEnvironment(process.env))
    : { credential: "subscription" as const, credential_source: undefined };
  const marker = creditsMarkerStatus();
  return {
    credential: details.credential,
    credential_source: details.credential_source ?? null,
    credits_unavailable_marker: {
      path: marker.path,
      present: marker.present,
      fresh: marker.fresh,
      expires_at: marker.expiresAt ?? null,
    },
  };
}

const markerText = (marker: {
  present: boolean;
  fresh: boolean;
  expires_at: string | null;
}): string => {
  if (marker.fresh) return `fresh until ${marker.expires_at}`;
  return marker.present ? "stale" : "absent";
};

const show = (value: unknown): string => {
  if (value === undefined) return "undefined";
  return typeof value === "string" ? value : JSON.stringify(value);
};

const NOT_SET = "(not set)";
/** The repository has no `route.allow`, so the user policy (L3) decides the routes. */
const ROUTES_NOT_SET = "(not set: user routing policy applies)";

/** An unset value reads as `(not set)`, never as `null`, `-` or `undefined`. */
const shown = (value: unknown): string =>
  value === undefined || value === null ? NOT_SET : show(value);

/** One line per layer; each row's `[source]` repeats the same `L1 <path>` or `L2 <path>` label. */
function layerLines(repo: View["repository"]): string[] {
  const l1 =
    repo.l1_path === null
      ? "L1 trunk:agx.toml  (absent)"
      : `L1 ${repo.l1_path}`;
  const l2 =
    repo.l2_path === null
      ? "L2 <XDG config>/agx/repos/<name>.toml  (absent)"
      : `L2 ${repo.l2_path}`;
  return [`  ${l1}`, `  ${l2}`];
}

const LONG_VALUE = 60;

/** Align key, value and `[source]`; a long value does not widen the value column. */
function rows(entries: Array<[string, string, string]>): string[] {
  const keyWidth = Math.max(0, ...entries.map(([key]) => key.length));
  const valueWidth = Math.max(
    0,
    ...entries.map(([, value]) => value.length).filter((n) => n <= LONG_VALUE),
  );
  return entries.map(([key, value, source]) => {
    const line = `  ${key.padEnd(keyWidth)}  ${value.padEnd(valueWidth)}`;
    return source === "" ? line.trimEnd() : `${line}  [${source}]`;
  });
}

type View = {
  repository: ReturnType<typeof repositorySection>;
  routing: ReturnType<typeof routingSection>;
  credential: ReturnType<typeof credentialSection>;
};

function human(view: View): string {
  const repository: Array<[string, string, string]> = Object.entries(
    view.repository.values,
  ).map(([key, item]) => [
    key,
    key === "route.allow" && item.value === null
      ? ROUTES_NOT_SET
      : shown(item.value),
    item.source,
  ]);
  const keep: Array<[string, string, string]> = view.repository[
    "ws.keep"
  ].entries.map((item) => ["ws.keep", item.value, item.source]);
  if (keep.length === 0) keep.push(["ws.keep", "[]", "default"]);
  const routing: Array<[string, string, string]> = Object.entries(
    view.routing.values,
  ).map(([key, item]) => [key, shown(item.value), item.source]);
  const marker = view.credential.credits_unavailable_marker;
  const credential: Array<[string, string, string]> = [
    ["credential", view.credential.credential, ""],
    ["credential_source", shown(view.credential.credential_source), ""],
    ["credits-unavailable marker", markerText(marker), marker.path],
  ];
  const repo = view.repository;
  return [
    `Repository ${repo.root}`,
    ...layerLines(repo),
    "",
    ...rows([...repository, ...keep]),
    "",
    `Routing (L3 user policy: ${view.routing.policy.source})`,
    ...rows(routing),
    "",
    "Credential (the key is never shown)",
    ...rows(credential),
    "",
  ].join("\n");
}

/** `agx worker config`: read-only; writes no file, starts no worker, calls no Jev. */
export async function configView(options: {
  repo?: string | undefined;
  json: boolean;
}): Promise<number> {
  const target = await onPathAsync(resolve(options.repo ?? "."), async () =>
    realpath(resolve(options.repo ?? ".")),
  );
  if (target.isErr()) {
    process.stderr.write(
      `agx worker config: ${oneLine(target.error.message)}\n`,
    );
    return 2;
  }
  const config = await resolveAgxConfigWithProvenance(target.value);
  if (config.isErr()) {
    process.stderr.write(
      `agx worker config: ${oneLine(config.error.message)}\n`,
    );
    return InspectionUnavailable.is(config.error) ? 75 : 2;
  }
  const loaded = await loadRoster({ repoRoot: target.value });
  if (loaded.isErr()) {
    process.stderr.write(
      `agx worker config: ${oneLine(loaded.error.message)}\n`,
    );
    return 2;
  }
  const view: View = {
    repository: repositorySection(config.value),
    routing: routingSection(loaded.value, config.value),
    credential: credentialSection(
      loaded.value.roster.auto.routes.includes("claude-api"),
    ),
  };
  process.stdout.write(
    options.json ? `${JSON.stringify(view)}\n` : human(view),
  );
  return 0;
}

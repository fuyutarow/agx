import { refuse, type WorkspaceError, LegacyConfigFound } from "#src/errors.ts";
import { Result } from "better-result";
import { onPathAsync, PathMissing } from "@agx/shared/system.ts";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveAgxConfigWithProvenance } from "@agx/shared/agx-config.ts";

export type Repo = {
  backing: string;
  name: string;
  parent: string;
  wsRoot: string;
};
export type Config = {
  ready: string[];
  trunk: string;
  trunkConfigured: boolean;
  keep: string[];
  regenerable: string[];
  unjudgedWarnHours?: number;
  policyRevision: string | undefined;
  workingCopyPolicyDiffers: boolean | undefined;
};
type ResolvedConfig = Config & { policySource: string };

export const CONFIG_FILE = "agx.toml";
const LEGACY_CONFIG_FILE = ".ws.toml";
export const trunkSettingHint = (bookmark: string): string =>
  `set [ws].trunk in ${CONFIG_FILE}: trunk = ${JSON.stringify(bookmark)}`;

/** Refuse the retired file, then resolve shared main-checkout L1/L2 policy. */
export async function readConfig(
  repo: Repo,
): Promise<Result<ResolvedConfig, WorkspaceError>> {
  const legacyPath = join(repo.backing, LEGACY_CONFIG_FILE);
  const legacyFile = await onPathAsync(legacyPath, async () =>
    lstat(legacyPath),
  );
  if (legacyFile.isOk()) {
    const rendered = await onPathAsync(legacyPath, async () => {
      const parsed = Bun.TOML.parse(await readFile(legacyPath, "utf8"));
      return Bun.TOML.stringify({ schema: 1, ws: parsed });
    });
    const equivalent = legacyMigration(rendered);
    const message = equivalent.isOk()
      ? `${legacyPath} is retired. Replace ${CONFIG_FILE} with:\n${equivalent.value}\nThen delete ${LEGACY_CONFIG_FILE}.`
      : `${legacyPath} is retired; cannot render a valid [ws] migration (${equivalent.error.message}). Delete ${LEGACY_CONFIG_FILE}.`;
    return Result.err(new LegacyConfigFound({ message }));
  }
  if (!PathMissing.is(legacyFile.error)) return Result.err(legacyFile.error);

  const shared = await resolveAgxConfigWithProvenance(repo.backing, {
    vcs: "jj",
  });
  if (shared.isErr()) return Result.err(shared.error);
  return Result.ok({
    policySource: shared.value.policySource,
    ready: shared.value.ready,
    trunk: shared.value.trunk,
    trunkConfigured: shared.value.trunkConfigured,
    keep: shared.value.keep,
    regenerable: shared.value.regenerable,
    unjudgedWarnHours: shared.value.unjudgedWarnHours,
    policyRevision: shared.value.policyRevision,
    workingCopyPolicyDiffers: shared.value.workingCopyPolicyDiffers,
  });
}

export function reportReadyPlan(config: Config): void {
  const revision = config.policyRevision ?? "unknown revision";
  process.stderr.write(`ws: policy: agx.toml at ${revision}\n`);
  if (config.workingCopyPolicyDiffers === true)
    process.stderr.write(
      `ws: policy: working-copy agx.toml differs from the policy snapshot at ${revision}; working-copy policy is not used\n`,
    );
  if (config.ready.length === 0) {
    process.stderr.write(
      `ws: ready: none declared in agx.toml at ${revision}\n`,
    );
    return;
  }
  for (const [index, command] of config.ready.entries())
    process.stderr.write(
      `ws: ready: will run ${index + 1}/${config.ready.length}: ${command}\n`,
    );
}

function legacyMigration(
  rendered: Result<string | undefined, WorkspaceError>,
): Result<string, WorkspaceError> {
  if (rendered.isErr()) return rendered;
  if (rendered.value === undefined)
    return refuse("TOML serializer returned no migration");
  return Result.ok(rendered.value.trimEnd());
}

import { onPathAsync } from "@agx/shared/system.ts";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { parseNextTicket } from "#src/next/ticket.ts";
import { route, routingBrief } from "#src/next/route.ts";
import { loadRoster, ROUTING_OBJECTIVE } from "#src/roster/index.ts";
import { printPreflightFailures, recordRefusal } from "#src/next/preflight.ts";
import { resolveTicketReference } from "#src/next/ticket-home.ts";

const oneLine = (reason: string): string => reason.replaceAll(/[\r\n]+/gu, " ");

export async function roster(ticketPath?: string): Promise<number> {
  if (ticketPath !== undefined) {
    const reference = await resolveTicketReference(ticketPath, process.cwd());
    if (reference.contextError !== undefined) {
      process.stderr.write(`agx-worker roster: ${reference.contextError}\n`);
      return reference.contextExitCode ?? 2;
    }
    const source = await onPathAsync(reference.path, async () =>
      readFile(reference.path),
    );
    if (source.isErr()) {
      const searched =
        reference.searchedPaths.length === 0
          ? source.error.message
          : `no such ticket: ${reference.input}; searched: ${reference.searchedPaths.map((path) => JSON.stringify(path)).join(", ")}`;
      process.stderr.write(`agx-worker roster: ${searched}\n`);
      return 1;
    }
    const parsed = parseNextTicket(source.value.toString("utf8"));
    if ((parsed.intake?.length ?? 0) > 0) {
      const failures = parsed.intake ?? [];
      recordRefusal(reference.path, process.cwd(), source.value, failures);
      return printPreflightFailures(failures);
    }
    if (!parsed.success) {
      process.stderr.write(`agx-worker roster: ${parsed.reason}\n`);
      return 2;
    }
    const row = await route(
      routingBrief(parsed.ticket, parsed.prose),
      parsed.ticket.capabilities,
      parsed.ticket.timeout_s ?? 600,
      [],
      {},
      {
        min_effort: parsed.ticket.min_effort,
        min_class: parsed.ticket.min_class,
        path: resolve(reference.path),
        sha256: createHash("sha256").update(source.value).digest("hex"),
      },
    );
    process.stdout.write(`${JSON.stringify(row)}\n`);
    return 0;
  }
  const loaded = await loadRoster();
  if (loaded.isErr()) {
    process.stderr.write(
      `agx worker roster: ${oneLine(loaded.error.message)}\n`,
    );
    return 1;
  }
  process.stdout.write(
    `${JSON.stringify({ ...loaded.value.roster, objective: ROUTING_OBJECTIVE, policy: loaded.value.policy })}\n`,
  );
  return 0;
}

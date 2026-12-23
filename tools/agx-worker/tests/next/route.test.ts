import { createHash } from "node:crypto";
import {
  recordRoutingRefusal,
  routingEvents,
} from "#src/next/routing-events.ts";
import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { writeUsageSnapshot } from "#tests/next/usage-snapshot.fixture.ts";
import {
  loadRoster,
  criterionFor,
  ROUTING_OBJECTIVE,
} from "#src/roster/index.ts";
import { readRouteUsage } from "#src/next/usage.ts";
import { blindCriterion, route, routingBrief } from "#src/next/route.ts";
import { append, events, now, flushRunPublications } from "#src/next/store.ts";
import { parseNextTicket } from "#src/next/ticket.ts";
import { prepareTicketRepo } from "#tests/ticket-repo.ts";
import { subprocessEnvironment } from "@agx/shared/subprocess-env.ts";

// Each route() reads the roster and usage state from disk; on a loaded host a
// test with several picks exceeds the 5 s default.
setDefaultTimeout(60_000);

const RoutingRequest = z.looseObject({
  state: z.looseObject({
    task: z.string(),
  }),
  questions: z.looseObject({
    worker: z.looseObject({
      instructions: z.string(),
      criteria: z.record(z.string(), z.string()),
    }),
  }),
});

function loadedRosterShape(loaded: Awaited<ReturnType<typeof loadRoster>>) {
  if (loaded.isErr()) return expect.unreachable(loaded.error.message);
  return loaded.value.roster;
}

const priorRoster = process.env["AGX_CONFIG"];
const priorUrl = process.env["JEV_URL"];
const priorHome = process.env["HOME"];
const priorStateDir = process.env["AGX_STATE_DIR"];
const priorTypesafeKey = process.env["TYPESAFE_API_KEY"];
const servers: ReturnType<typeof Bun.serve>[] = [];
const roots: string[] = [];
// Claude rows carry AA durations since 1.22.75, so with both routes open the cheapest
// row that clears the localized bar (TB4 15) is haiku-medium, not terra-low.
const LOCALIZED_SELECTION = "haiku-medium";

async function isolateState() {
  const root = await mkdtemp(join(tmpdir(), "agx-route-"));
  roots.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  // Jev is posted only when a key resolves; pin one so the local server always answers
  // instead of the result depending on the live fnox or legacy key file.
  process.env["TYPESAFE_API_KEY"] = "routing-fixture-secret";
  await writeFile(
    join(root, "catalog.toml"),
    await readFile(
      new URL("../../src/roster/catalog.toml", import.meta.url),
      "utf8",
    ),
  );
  const roster = await readFile(
    new URL("../../src/roster/policy.example.toml", import.meta.url),
    "utf8",
  );
  process.env["AGX_CONFIG"] = join(root, "roster.toml");
  await writeFile(process.env["AGX_CONFIG"], roster);
  process.env["HOME"] = home;
  process.env["AGX_STATE_DIR"] = join(root, "state");
  return { root, home };
}

// A statusline snapshot is always older than the routing call that reads it. A snapshot stamped
// at the very instant of the call would count as stale whenever the wall clock moves back.
const SNAPSHOT_AGE_MS = 60_000;
function installUsage(
  home: string,
  measuredAtMs: number,
  claudePercent: number,
  claudeElapsed: number,
  codexPercent: number,
  codexElapsed: number,
  claudeResetKnown = true,
) {
  const measuredSeconds = measuredAtMs / 1000;
  const fiveHours = 5 * 60 * 60;
  const sevenDays = 7 * 24 * 60 * 60;
  const written = writeUsageSnapshot(
    {
      rl5: 12,
      rl5Reset: measuredSeconds + fiveHours * 0.05,
      rl7: claudePercent,
      rl7Reset: claudeResetKnown
        ? measuredSeconds + sevenDays * (1 - claudeElapsed)
        : undefined,
      codexRate: {
        windows: [
          {
            minutes: 10080,
            percent: codexPercent,
            reset: measuredSeconds + sevenDays * (1 - codexElapsed),
          },
        ],
        mtimeMs: measuredAtMs,
      },
    },
    measuredSeconds,
    { HOME: home },
  );
  expect(written).toBe(true);
}

function startServer(
  choice: string,
  probabilities?: Record<string, number>,
  catalogPath?: string,
) {
  let requestBody: z.output<typeof RoutingRequest> | undefined;
  let wireBody: z.output<typeof RoutingRequest> | undefined;
  let rawBody: string | undefined;
  let calls = 0;
  let wireIds: Record<string, string> = {};
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      rawBody = await request.text();
      const parsed = jsonOf(RoutingRequest).safeParse(rawBody);
      calls++;
      if (parsed.success) {
        wireBody = parsed.data;
        const loaded = await loadRoster(
          catalogPath === undefined ? {} : { catalogPath },
        );
        if (loaded.isErr())
          return new Response(loaded.error.message, { status: 500 });
        const roster = loaded.value.roster;
        const criteria = parsed.data.questions.worker.criteria;
        wireIds = Object.fromEntries(
          Object.entries(criteria).flatMap(([id, value]) => {
            const matchedRow = roster.choice.find((row) =>
              value.startsWith(
                blindCriterion(criterionFor(roster, row), roster.choice).split(
                  " Price ",
                )[0] ?? "",
              ),
            );
            return matchedRow === undefined ? [] : [[matchedRow.id, id]];
          }),
        );
        requestBody = parsed.data;
      }
      const wireChoice = wireIds[choice] ?? choice;
      const wireProbabilities =
        probabilities === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(probabilities).map(([id, value]) => [
                wireIds[id] ?? id,
                value,
              ]),
            );
      return Response.json({
        answers: {
          worker: {
            choice: wireChoice,
            ...(wireProbabilities === undefined
              ? {}
              : { probabilities: wireProbabilities }),
          },
        },
      });
    },
  });
  servers.push(server);
  process.env["JEV_URL"] = `http://127.0.0.1:${server.port}/choice`;
  return {
    server,
    request: () => requestBody,
    rawRequest: () => wireBody,
    rawBody: () => rawBody,
    calls: () => calls,
    wireIds: () => wireIds,
  };
}

function appendStarted(row: string) {
  append({
    kind: "started",
    id: `test-${crypto.randomUUID()}`,
    at: now(),
    ticket: "route-test",
    writes: [],
    cwd: tmpdir(),
    workspace: tmpdir(),
    row,
    dispatcher_session: null,
    vendor_session: null,
    pid: 0,
  });
  return events().findLast((event) => event.kind === "started");
}

/**
 * A started record carries only decision_id; the pick audit is read from
 * routing.jsonl, where it is written once (the first row for that decision).
 */
function pickAuditOf(
  started: { decision_id?: string | undefined } | undefined,
) {
  const id = started?.decision_id;
  if (id === undefined) expect.unreachable("started record has no decision_id");
  const row = routingEvents().events.find(
    (event) => event.audit?.["decision_id"] === id,
  );
  if (row === undefined) expect.unreachable(`no routing row for ${id}`);
  const audit = row.audit ?? {};
  return {
    audit,
    source: row.source,
    probabilities: audit["choice_probabilities"],
    answer: audit["answer"],
    usage_snapshot: audit["usage_snapshot"],
  };
}

/** A routing failure: the refusal result, its single-line reason and the recorded journal event. */
async function expectRefusal(brief: string, timeoutS = 600) {
  const result = await route(brief, [], timeoutS, [], {}, null, {
    capacityRetry: true,
    timeoutMs: 2000,
  });
  expect(result.kind).toBe("refused");
  if (result.kind !== "refused") return expect.unreachable("not refused");
  expect(result.exitCode).toBe(2);
  expect(result.message.startsWith("route refused: ")).toBe(true);
  expect(result.message.endsWith("\n")).toBe(true);
  expect(result.message.slice(0, -1)).not.toContain("\n");
  const event = routingEvents().events.at(-1);
  expect(event?.row).toBeNull();
  expect(event?.outcome).toBe("refusal");
  expect(event?.audit?.["reason"]).toBe(result.message);
  return { message: result.message, event };
}

afterEach(async () => {
  await flushRunPublications();
  if (priorRoster === undefined) delete process.env["AGX_CONFIG"];
  else process.env["AGX_CONFIG"] = priorRoster;
  for (const server of servers.splice(0)) await server.stop(true);
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
  if (priorUrl === undefined) delete process.env["JEV_URL"];
  else process.env["JEV_URL"] = priorUrl;
  if (priorHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = priorHome;
  if (priorStateDir === undefined) delete process.env["AGX_STATE_DIR"];
  else process.env["AGX_STATE_DIR"] = priorStateDir;
  if (priorTypesafeKey === undefined) delete process.env["TYPESAFE_API_KEY"];
  else process.env["TYPESAFE_API_KEY"] = priorTypesafeKey;
});

describe("retired Jev endpoint overrides", () => {
  for (const name of ["AGX_NEXT_JEV_URL", "JEX_JEV_URL"]) {
    for (const value of ["", "https://retired.invalid"]) {
      test(`rejects ${name}=${JSON.stringify(value)} before sending`, async () => {
        await isolateState();
        const server = startServer("localized");
        const child = Bun.spawn(
          [
            process.execPath,
            "--eval",
            `import { route } from ${JSON.stringify(new URL("../../src/next/route.ts", import.meta.url).pathname)}; await route("retired override");`,
          ],
          {
            env: { ...subprocessEnvironment(), [name]: value },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          },
        );
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exit).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain(name);
        expect(stderr).toContain("use JEV_URL instead");
        expect(server.request()).toBeUndefined();
      });
    }
  }
});

describe("capability constrained routing", () => {
  for (const capabilities of [[], ["terminal-agentic", "long-tool-loop"]]) {
    for (const probabilities of [undefined, { localized: 1 }]) {
      test(`codex allowlist excludes Claude offers and picks: ${JSON.stringify({ capabilities, probabilities })}`, async () => {
        const { root } = await isolateState();
        const path = join(root, "roster.toml");
        await writeFile(
          path,
          (await readFile(path, "utf8")).replace(
            /^allow = .*$/mu,
            'allow = ["codex"]',
          ),
        );
        const server = startServer("localized", probabilities);
        const selected = await route(
          "Claude hook edit requiring strong capability",
          capabilities,
        );
        expect(selected.route).toBe("codex");
        const criteria = server.request()?.questions.worker.criteria ?? {};
        expect(typeof criteria["mechanical"]).toBe("string");
        expect(typeof criteria["localized"]).toBe("string");
        expect(typeof criteria["cross_module"]).toBe("string");
        expect(
          Object.keys(criteria).some((id) => id.startsWith("model_")),
        ).toBe(false);
        expect(server.request()?.state["routes"]).toBeUndefined();
      });
    }
  }

  // Removed: "no eligible capability rows names the route filter" tested the retired
  // capability-tag TB4 gate; requirement bars now derive only from ticket class.

  test("check reports the active route filter, defaulting to both routes", async () => {
    const { root } = await isolateState();
    startServer("localized");
    await prepareTicketRepo(root);
    const ticket = join(root, "ticket.md");
    await writeFile(
      ticket,
      '+++\nschema = 2\nwrites = []\nverify = ["true"]\noutcome = "check routes"\n[proposition]\nid = "ROUTES"\nclaim = "filter is visible"\nrefuted_by = "filter missing"\n+++\nCheck routes.\n',
    );
    const path = join(root, "roster.toml");
    const original = await readFile(path, "utf8");
    await Promise.all(
      [undefined, '["codex"]'].map(async (routes, index) => {
        const configPath = join(root, `roster-${index}.toml`);
        await writeFile(
          configPath,
          routes === undefined
            ? original
            : original.replace(/^allow = .*$/mu, `allow = ${routes}`),
        );
        const child = Bun.spawn(
          [
            process.execPath,
            "tools/agx-worker/src/next/cli.ts",
            "check",
            ticket,
            "--cd",
            root,
          ],
          {
            env: {
              ...subprocessEnvironment(),
              AGX_CONFIG: configPath,
              TYPESAFE_API_KEY: "routing-fixture-secret",
              // Prevent mise from reading the user configuration outside the fixture.
              MISE_NO_CONFIG: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          },
        );
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(stderr).toBe("");
        expect(exit).toBe(0);
        expect(stdout).toContain(
          `routes=${routes ?? JSON.stringify(["codex", "claude-session"])}`,
        );
      }),
    );
  });

  test("local accepted and rejected history cannot change the Jev request", async () => {
    const capture = async (decisions: readonly string[]) => {
      await isolateState();
      for (const decision of decisions) {
        const started = appendStarted("sol-medium");
        expect(started?.kind).toBe("started");
        if (started?.kind !== "started") continue;
        append({
          kind: "ended",
          id: started.id,
          at: now(),
          exit: 0,
          outcome: "ok",
          report_path: null,
          vendor_session: null,
        });
        append({
          kind: "judged",
          id: started.id,
          at: now(),
          decision,
          note: "audit-only local judgment",
        });
      }
      const server = startServer("localized");
      expect((await route("same frozen ticket")).id).toBe(LOCALIZED_SELECTION);
      const request = server.request();
      expect(request).toBeDefined();
      const classCriteria = Object.keys(
        request?.questions.worker.criteria ?? {},
      );
      expect(classCriteria).toContain("mechanical");
      expect(classCriteria).toContain("localized");
      expect(classCriteria).toContain("cross_module");
      return request;
    };

    const successSkew = await capture(["accept", "accept", "accept", "accept"]);
    const empty = await capture([]);
    const inverted = await capture(["reject", "reject", "reject", "reject"]);
    expect(empty).toStrictEqual(successSkew);
    expect(inverted).toStrictEqual(successSkew);
  });

  test("historical Sol 6.1 grades cannot alter class-based selection", async () => {
    await isolateState();
    const started = appendStarted("sol-high");
    expect(started?.kind).toBe("started");
    if (started?.kind !== "started") return;
    append({
      kind: "ended",
      id: started.id,
      at: now(),
      exit: 0,
      outcome: "ok",
      report_path: null,
      vendor_session: null,
    });
    append({
      kind: "judged",
      id: started.id,
      at: now(),
      decision: "accept",
      note: "historical Sol 6.1 acceptance",
    });
    const server = startServer("localized");
    expect((await route("generation-isolation replay")).id).toBe(
      LOCALIZED_SELECTION,
    );
    expect(
      server.request()?.questions.worker.criteria["localized"],
    ).toBeDefined();
    expect(
      server.request()?.questions.worker.criteria["cross_module"],
    ).toBeDefined();
  });
  test("ROUTER-PURPOSE: built request carries the classification purpose", async () => {
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    // Claude 5h = .12 - .84 = -.72; Claude 7d = .20 - .12 = +.08.
    installUsage(home, nowMs - SNAPSHOT_AGE_MS, 20, 0.12, 34, 0.11);
    expect(
      writeUsageSnapshot(
        {
          rl5: 12,
          rl5Reset: nowMs / 1000 + 18000 * 0.16,
          rl7: 20,
          rl7Reset: nowMs / 1000 + 604800 * 0.88,
          codexRate: {
            windows: [
              {
                minutes: 10080,
                percent: 34,
                reset: nowMs / 1000 + 604800 * 0.89,
              },
            ],
            mtimeMs: nowMs,
          },
        },
        nowMs / 1000,
        { HOME: home },
      ),
    ).toBe(true);
    const server = startServer("localized", { localized: 1 });
    expect((await route("owner ruling replay")).id).toBe(LOCALIZED_SELECTION);
    const request = server.request();
    expect(request?.state["history"]).toBeUndefined();
    expect(request?.state.task.length).toBeLessThanOrEqual(2400);
    expect(request?.questions.worker.instructions).toContain(ROUTING_OBJECTIVE);
    expect(request?.questions.worker.instructions).toContain(
      "classify this ticket",
    );
    expect(request?.questions.worker.instructions).not.toContain(
      "A. Capability sufficiency (hard)",
    );
    const classCriteria = Object.keys(request?.questions.worker.criteria ?? {});
    expect(classCriteria).toContain("mechanical");
    expect(classCriteria).toContain("localized");
    expect(classCriteria).toContain("cross_module");
    expect(request?.state["routes"]).toBeUndefined();
    expect(JSON.stringify(request?.state)).not.toMatch(
      /windows|used_percent|elapsed_fraction|pace/u,
    );
    expect(request?.questions.worker.criteria["localized"]).toBeDefined();
    expect(request?.questions.worker.instructions).toContain(ROUTING_OBJECTIVE);
    expect(ROUTING_OBJECTIVE).not.toContain("Subscription health");
  });

  test("route contract: a row whose published duration exceeds the time box is not offered", async () => {
    await isolateState();
    const loaded = await loadRoster();
    if (loaded.isErr()) expect.unreachable(loaded.error.message);
    const duration = loaded.value.roster.choice.find(
      (row) => row.id === "luna-high",
    )?.aa_time_per_task_s;
    if (duration === undefined)
      expect.unreachable("missing published duration");
    // A 600s ticket has a 360s published-duration budget.
    const server = startServer("mechanical", { mechanical: 1 });
    const selected = await route("time-box margin", [], 600);
    expect(selected.aa_time_per_task_s).toBeLessThanOrEqual(360);
    const request = server.rawRequest();
    if (request === undefined) expect.unreachable("missing Jev request");
    expect(request.state).not.toHaveProperty("task_size");
    expect(request.state).not.toHaveProperty("published_task_metrics");
    expect(
      server.request()?.questions.worker.criteria["mechanical"],
    ).toBeDefined();
    const filters = z
      .array(z.object({ reason: z.string(), removed: z.array(z.unknown()) }))
      .safeParse(routingEvents().events.at(-1)?.audit?.["filters"]);
    if (!filters.success) expect.unreachable("missing routing filter audit");
    expect(
      filters.data.find(
        (filter) => filter.reason === "published duration exceeds time box",
      )?.removed,
    ).toContainEqual({
      row: "luna-max",
      detail: {
        aa_time_per_task_s: 597.3140575781733,
        timeout_s: 600,
      },
    });
    const boundary = startServer("mechanical", { mechanical: 1 });
    const exact = await route("exact margin boundary", [], duration / 0.6);
    expect(exact.aa_time_per_task_s).toBeLessThanOrEqual(duration);
    expect(boundary.calls()).toBe(1);
    const shorter = startServer("mechanical", { mechanical: 1 });
    const below = await route("below boundary", [], duration / 0.6 - 0.0001);
    expect(below.aa_time_per_task_s).toBeLessThanOrEqual(duration - 0.00006);
    expect(shorter.calls()).toBe(1);
    const longer = startServer("mechanical", { mechanical: 1 });
    await route("max fits with margin", [], 1000);
    expect(longer.calls()).toBe(1);
  });

  test("fresh Codex source survives consecutive picks and empty statusline publication", async () => {
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    const dir = join(home, ".codex", "sessions", "2026", "01", "01");
    mkdirSync(dir, { recursive: true });
    const source = join(dir, "rollout-account.jsonl");
    await Bun.write(
      source,
      `${JSON.stringify({
        timestamp: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            secondary: {
              used_percent: 34,
              window_minutes: 10080,
              resets_at: nowMs / 1000 + 604800 * 0.89,
            },
          },
        },
      })}\n`,
    );
    // A newer session with no rate event must not hide the fresh account source.
    await Bun.write(
      join(dir, "rollout-empty.jsonl"),
      '{"type":"session_meta"}\n',
    );
    installUsage(home, nowMs - SNAPSHOT_AGE_MS, 20, 0.12, 34, 0.11);
    expect((await readRouteUsage(nowMs + 1000)).codex.usage_status).toBe(
      "fresh",
    );
    expect(writeUsageSnapshot({}, nowMs / 1000 + 120, { HOME: home })).toBe(
      true,
    );
    const second = await readRouteUsage(nowMs + 120000);
    expect(second.codex.usage_status).toBe("fresh");
    expect(second.codex.source_reason).toBe(
      "fresh Codex 7d rollout rate event",
    );
    expect(second.codex.windows["7d"]?.used_percent).toBe(34);
    const third = await readRouteUsage(nowMs + 180000);
    expect(third.codex.usage_status).toBe("fresh");
    const stale = await readRouteUsage(nowMs + 16 * 60000);
    expect(stale.codex.usage_status).toBe("unknown");
    expect(stale.codex.source_reason).toBe("no fresh Codex rollout source");
  });

  test("missing Codex source is explained in the pick audit", async () => {
    await isolateState();
    startServer("localized", { localized: 1 });
    const selected = await route("missing source audit");
    const started = appendStarted(selected.id);
    if (started?.kind === "started") {
      expect(started.pick_audit).toBeUndefined();
      expect(pickAuditOf(started).usage_snapshot).toMatchObject({
        codex: { source_reason: "no fresh Codex rollout source" },
      });
    }
  });

  test("th-purge ticket class retains the extended timeout and class-based score bar", async () => {
    await isolateState();
    const server = startServer("cross_module", { cross_module: 1 });
    const parsed = parseNextTicket(
      `+++\nschema = 2\nname = "th-purge"\nwrites = ["PURGE-MANIFEST.tsv", "admission/**"]\noutcome = "inventory, classify, retain, and verify every theory file"\ntimeout_s = 14400\ncapabilities = ["terminal-agentic", "long-tool-loop", "bulk-classification"]\n[proposition]\nid = "TH-PURGE-1"\nclaim = "every THEORY file is retained byte-exact in canonical v1"\nrefuted_by = "a THEORY row lacks a verified v1 id or has a byte mismatch"\n+++\nInventory all prose research artifacts.\n`,
    );
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const selected = await route(
      "inventory and classify the repo",
      parsed.ticket.capabilities,
      parsed.ticket.timeout_s,
    );
    expect(selected.id).toBe("terra-high");
    expect(server.request()?.state["routes"]).toBeUndefined();
    expect(server.request()?.state).not.toHaveProperty("task_size");
    expect(
      server.request()?.questions.worker.criteria["cross_module"],
    ).toBeDefined();
    expect(
      Object.keys(server.request()?.questions.worker.criteria ?? {}).some(
        (id) => id.startsWith("model_"),
      ),
    ).toBe(false);
    const criteria = Object.values(
      server.request()?.questions.worker.criteria ?? {},
    );
    const routeBias = [["choose", "a", "model"]].map((words) =>
      words.join(" "),
    );
    expect(
      criteria.every((row) =>
        routeBias.every((phrase) => !row.includes(phrase)),
      ),
    ).toBe(true);
    expect(
      routeBias.every(
        (phrase) =>
          !(server.request()?.questions.worker.instructions ?? "").includes(
            phrase,
          ),
      ),
    ).toBe(true);
    const retry = await route(
      "inventory and classify the repo",
      parsed.ticket.capabilities,
      parsed.ticket.timeout_s,
      ["terra-high"],
    );
    expect(retry.id).not.toBe("terra-high");
    appendStarted(retry.id);
  });

  test("subscription pace is excluded from ticket classification", async () => {
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    installUsage(home, nowMs - SNAPSHOT_AGE_MS, 3, 0.94, 45, 0.28);
    const server = startServer("localized", { localized: 1 });

    const selected = await route("comparable routing replay");
    expect(selected.id).toBe(LOCALIZED_SELECTION);
    const request = server.request();
    expect(request?.state["routes"]).toBeUndefined();
    expect(JSON.stringify(request?.state)).not.toMatch(
      /windows|used_percent|elapsed_fraction|pace/u,
    );
    expect(request?.questions.worker.criteria["localized"]).toBeDefined();

    const started = appendStarted(selected.id);
    expect(started?.kind).toBe("started");
    if (started?.kind === "started")
      expect(pickAuditOf(started)).toMatchObject({
        source: "jev-classified",
        probabilities: { localized: 1 },
      });
  });

  test("a route above its weekly limit is unavailable and its rows are excluded", async () => {
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    installUsage(home, nowMs - SNAPSHOT_AGE_MS, 101, 0.94, 45, 0.28, false);
    const server = startServer("localized", { localized: 1 });

    const selected = await route("exclude a capped route");
    expect(selected.route).toBe("codex");
    expect(server.request()?.state["routes"]).toBe(undefined);
    expect(
      server.request()?.questions.worker.criteria["localized"],
    ).toBeDefined();
    expect(
      Object.keys(server.request()?.questions.worker.criteria ?? {}).some(
        (id) => id.startsWith("model_"),
      ),
    ).toBe(false);
    appendStarted(selected.id);
  });

  test("a snapshot measured later than now is stale, so a capped route is not excluded", async () => {
    // The wall clock of a machine can move back. A snapshot written just before then carries a
    // time later than the routing call that reads it; the same input as the capped-route test
    // above then excludes nothing.
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    installUsage(home, nowMs + 60_000, 101, 0.94, 45, 0.28, false);
    startServer("localized", { localized: 1 });

    const selected = await route("snapshot ahead of the clock");
    expect(selected.route).toBe("claude-session");
    appendStarted(selected.id);
  });

  test("stale usage is neutral and does not exclude either route", async () => {
    const { home } = await isolateState();
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    installUsage(home, nowMs - 16 * 60 * 1000, 100, 0.94, 45, 0.28);
    const server = startServer("localized", { localized: 1 });

    const selected = await route("stale usage replay");
    expect(server.request()?.state["routes"]).toBeUndefined();
    appendStarted(selected.id);
  });

  test("an invalid Jev choice is refused with its reason and keeps the probabilities", async () => {
    await isolateState();
    const server = startServer("not-a-roster-row", {
      "not-a-roster-row": 1,
    });

    const { message, event } = await expectRefusal("refusal audit replay");
    expect(message).toContain('Jev choice "not-a-roster-row"');
    expect(message).toContain("no row is substituted");
    expect(event?.source).toBe("refused-invalid-class");
    expect(event?.audit?.["choice_probabilities"]).toStrictEqual({
      "not-a-roster-row": 1,
    });
    expect(event?.audit?.["usage_snapshot"]).toBeDefined();
    expect(server.request()?.state["routes"]).toBeUndefined();
  });
});

test("combined candidate rejects mixed Sol generations before Jev, even outside auto routes", async () => {
  const { root } = await isolateState();
  const path = join(root, "roster.toml");
  await writeFile(
    path,
    (await readFile(path, "utf8")).replace(
      /^allow = .*$/mu,
      'allow = ["codex"]',
    ),
  );
  const catalogPath = join(root, "catalog.toml");
  await writeFile(
    catalogPath,
    (await readFile(catalogPath, "utf8")).replace(
      'id = "sol-low"\nroute = "codex"\nmodel = "gpt-6.1-sol"',
      'id = "sol-low"\nroute = "claude-session"\nmodel = "gpt-6.0-sol"',
    ),
  );
  const server = startServer("localized");
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import {route} from ${JSON.stringify(new URL("../../src/next/route.ts", import.meta.url).pathname)}; await route("mixed candidate", [], 600, [], { catalogPath: ${JSON.stringify(join(root, "catalog.toml"))} });`,
    ],
    {
      env: {
        ...subprocessEnvironment(),
        TYPESAFE_API_KEY: "routing-fixture-secret",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  // loadRoster failure is a configuration error (1); candidate exhaustion uses 2.
  expect(exit, stderr).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toStartWith(
    "agx: cannot read dispatch roster: model family sol has multiple generations:",
  );
  expect(stderr).toContain("Keep one generation for each family");
  expect(stderr).toContain("gpt-6.0-sol");
  expect(stderr).toContain("gpt-6.1-sol");
  expect(server.request()).toBeUndefined();
});

test("route contract: Jev payload hides roster rows while classifying the ticket", async () => {
  await isolateState();
  const loaded = await loadRoster();
  if (loaded.isErr()) expect.unreachable(loaded.error.message);
  const task = "User task mentions sol-medium and high effort verbatim";
  const server = startServer("localized", { localized: 1 });
  const selected = await route(task);
  const request = server.rawRequest();
  if (request === undefined) expect.unreachable("missing Jev request");
  expect(request.state.task).toBe(task);
  const rawBody = server.rawBody();
  if (rawBody === undefined) expect.unreachable("missing request body");
  const injected = rawBody.replace(
    JSON.stringify(task),
    JSON.stringify("[ticket omitted]"),
  );
  expect(injected).not.toContain("anonymization_map");
  for (const row of loaded.value.roster.choice) {
    expect(injected.toLowerCase()).not.toContain(row.id.toLowerCase());
    expect(injected.toLowerCase()).not.toContain(row.model.toLowerCase());
    const family = row.id.split("-")[0];
    if (family === undefined)
      expect.unreachable("row " + row.id + " has no family");
    expect(injected).not.toMatch(new RegExp("\\b" + family + "\\b", "iu"));
    for (const version of row.model.match(/\d+(?:[.-]\d+)+/gu) ?? [])
      expect(injected).not.toMatch(
        new RegExp(
          "(?<![\\d.])" + version.replaceAll(".", "\\.") + "(?![\\d.])",
          "u",
        ),
      );
  }
  expect(injected).not.toMatch(/\b(low|medium|high|xhigh|max|effort)\b/iu);
  expect(Object.keys(request.questions)).toStrictEqual(["worker"]);
  expect(Object.keys(request.questions.worker.criteria)).toStrictEqual([
    "mechanical",
    "localized",
    "cross_module",
    "split",
    "uncheckable",
    "contradiction",
  ]);
  expect(request.state).not.toHaveProperty("published_task_metrics");
  expect(selected.id).toBe(LOCALIZED_SELECTION);
  expect(server.calls()).toBe(1);
});

for (const reason of ["split", "uncheckable", "contradiction"] as const) {
  test(
    "return " +
      reason +
      " exits 2, records the answer and never reaches worker startup",
    async () => {
      const { root } = await isolateState();
      const server = startServer(reason, { [reason]: 1, model_0: 0 });
      const child = Bun.spawn(
        [
          process.execPath,
          "--eval",
          "import {route} from " +
            JSON.stringify(
              new URL("../../src/next/route.ts", import.meta.url).pathname,
            ) +
            "; await route('return fixture'); await Bun.write(" +
            JSON.stringify(join(root, "worker-started")) +
            ", 'started');",
        ],
        {
          env: {
            ...subprocessEnvironment(),
            TYPESAFE_API_KEY: "routing-fixture-secret",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        },
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain("ticket returned: " + reason);
      expect(stderr).toContain(
        server.rawRequest()?.questions.worker.criteria[reason] ??
          "missing criterion",
      );
      expect(stderr).toContain("Probability: 1");
      expect(stderr).toContain("ticket fields sent: task");
      expect(stderr).not.toContain("reason_code");
      expect(routingEvents().events.at(-1)).toMatchObject({
        source: "jev-return",
        row: null,
        outcome: "refusal",
      });
      expect(await Bun.file(join(root, "worker-started")).exists()).toBe(false);
      expect(server.calls()).toBe(1);
      const parsedRecord = jsonOf(
        z.object({
          reason: z.string(),
          reason_detail: z.string().optional(),
          pick_audit: z.object({
            answer: z.object({ choice: z.string() }),
            probabilities: z.record(z.string(), z.number()),
          }),
        }),
      ).safeParse(
        await readFile(join(root, "state", "routing-refusals.jsonl"), "utf8"),
      );
      expect(parsedRecord.success).toBe(true);
      if (!parsedRecord.success) return;
      const record = parsedRecord.data;
      expect(record.reason).toBe(reason);
      expect(record.reason_detail).toBeUndefined();
      expect(record.pick_audit.answer.choice).toBe(reason);
      expect(record.pick_audit.probabilities[reason]).toBe(1);
    },
  );
}

test("missing_input is invalid and historical refusals remain accepted", async () => {
  const { root } = await isolateState();
  const server = startServer("missing_input");
  const { message, event } = await expectRefusal("obsolete return fixture");
  expect(server.rawRequest()?.questions.worker.criteria).not.toHaveProperty(
    "missing_input",
  );
  expect(message).toContain('Jev choice "missing_input"');
  expect(event?.source).toBe("refused-invalid-class");
  const path = join(root, "state", "routing-refusals.jsonl");
  expect(await Bun.file(path).exists()).toBe(false);
  recordRoutingRefusal({
    ticket: "historical fixture",
    reason: "missing_input",
  });
  const recordedRefusal = jsonOf(
    z.looseObject({ reason: z.string() }),
  ).safeParse(await readFile(path, "utf8"));
  expect(recordedRefusal.success).toBe(true);
  if (recordedRefusal.success)
    expect(recordedRefusal.data.reason).toBe("missing_input");
});

test("a missing worker answer is refused and recorded, with no default row", async () => {
  await isolateState();
  const server = startServer("unused");
  server.server.reload({ fetch: () => Response.json({ answers: {} }) });
  const { message, event } = await expectRefusal("missing answer fixture");
  expect(message).toContain('no answer for question "worker"');
  expect(event?.source).toBe("refused-missing-answer");
  expect(event?.audit?.["answer"]).toBeNull();
});

test("an HTTP error from Jev is refused naming the status", async () => {
  await isolateState();
  const server = startServer("unused");
  server.server.reload({
    fetch: () => new Response("upstream down", { status: 503 }),
  });
  const { message, event } = await expectRefusal("http error fixture");
  expect(message).toContain(
    "route refused: Jev answered HTTP 503; no row is substituted",
  );
  expect(message).toContain("upstream down");
  expect(event?.source).toBe("refused-http-503");
  expect(event?.audit?.["http_status"]).toBe(503);
});

test("a 200 reply that is not a valid answer object is refused", async () => {
  await isolateState();
  const server = startServer("unused");
  server.server.reload({ fetch: () => Response.json({ nothing: true }) });
  const { message, event } = await expectRefusal("invalid response fixture");
  expect(message).toContain("Jev reply is not a valid answer");
  expect(event?.source).toBe("refused-invalid-response");
});

test("a time box no candidate fits is refused before Jev is asked", async () => {
  await isolateState();
  const server = startServer("localized");
  const { message, event } = await expectRefusal("tiny time box fixture", 1);
  expect(message).toStartWith(
    "route refused: no candidate in the 1 s time box (ticket timeout_s, default 600) among allowed routes [codex, claude-session]; rows without a published duration: ",
  );
  // The reader must be able to pick the next step from the message alone.
  expect(message).toContain("; rows removed before the time box: none. Fix: ");
  expect(message).toContain("raise timeout_s in the ticket");
  expect(event?.source).toBe("refused-no-row-in-time-box");
  expect(server.calls()).toBe(0);
});

test("blinding retains grammatical comparisons and compound meanings", async () => {
  await isolateState();
  const loaded = await loadRoster();
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;
  const rows = loaded.value.roster.choice;
  expect(
    blindCriterion(
      "low-cost contained reasoning when luna-low's capability is insufficient",
      rows,
    ),
  ).toBe(
    "inexpensive contained reasoning when another model's capability is insufficient",
  );
  expect(blindCriterion("strong low-effort coding or reasoning", rows)).toBe(
    "strong coding or reasoning at a modest setting",
  );
  expect(
    blindCriterion(
      "deep sol reasoning for tasks beyond lower-effort sol",
      rows,
    ),
  ).toBe(
    "deep model reasoning for tasks beyond another model at a less intensive setting",
  );
  expect(blindCriterion("where Sol 6.1 low is insufficient", rows)).toBe(
    "where another model at its lowest setting is insufficient",
  );
  expect(
    blindCriterion("AA 50, TB4 51.5%, SciCode 55.8%. Price $2/$10", rows),
  ).toBe("AA 50, TB4 51.5%, SciCode 55.8%. Price $2/$10");
});

test("every shipped Jev option is readable and keeps its row measurements", async () => {
  await isolateState();
  const loaded = await loadRoster();
  expect(loaded.isOk()).toBe(true);
  if (loaded.isErr()) return;
  const rows = loaded.value.roster.choice;
  const optionOrder = rows.toSorted(
    (a, b) =>
      ["low", "medium", "high", "xhigh", "max"].indexOf(a.effort) -
      ["low", "medium", "high", "xhigh", "max"].indexOf(b.effort),
  );
  const measurements = rows.map((row) => ({
    id: row.id,
    route: row.route,
    effort: row.effort,
    aa_index: row.aa_index,
    tb4: row.tb4,
    scicode: row.scicode,
    price_in: row.price_in,
    price_cached_in: row.price_cached_in,
    price_out: row.price_out,
  }));
  const texts = optionOrder.map((row) =>
    blindCriterion(criterionFor(loaded.value.roster, row), rows),
  );

  expect(texts).toHaveLength(rows.length);
  const quantitativeCriterion =
    /^Route (?:codex|claude-session|claude-api)\. (?:(?:AA|TB4|SciCode|CodingAgent) \d+(?:\.\d+)?%? \(Artificial Analysis, \d{4}-\d{2}-\d{2}\)(?:; (?:AA|TB4|SciCode|CodingAgent) \d+(?:\.\d+)?%? \(Artificial Analysis, \d{4}-\d{2}-\d{2}\))*|no published scores)\. Price (?:\$\d+(?:\.\d+)?|—)\/(?:\$\d+(?:\.\d+)?|—)\/(?:\$\d+(?:\.\d+)?|—) per 1M tokens in\/cache\/out(?: \(per-token price only\))?\.(?: Cost to run AA index: \$\d+(?:\.\d+)? \(\d+(?:\.\d+)?M tokens, AA \d{4}-\d{2}-\d{2}\)\.)? Multiple (?:\d+(?:\.\d+)?|unknown)x cheapest costed row\.$/u;
  for (const text of texts) {
    expect(text).toMatch(quantitativeCriterion);
    expect(text).not.toMatch(
      /\b(?:capable|task|work|where|insufficient|reasoning)\b/iu,
    );
  }
  for (const row of rows) expect(row).not.toHaveProperty("use_for");
  expect(optionOrder.map((row) => row.id)).toStrictEqual(
    rows
      .toSorted(
        (a, b) =>
          ["low", "medium", "high", "xhigh", "max"].indexOf(a.effort) -
          ["low", "medium", "high", "xhigh", "max"].indexOf(b.effort),
      )
      .map((row) => row.id),
  );
  expect(
    rows.map((row) => ({
      id: row.id,
      route: row.route,
      effort: row.effort,
      aa_index: row.aa_index,
      tb4: row.tb4,
      scicode: row.scicode,
      price_in: row.price_in,
      price_cached_in: row.price_cached_in,
      price_out: row.price_out,
    })),
  ).toStrictEqual(measurements);
  for (const text of texts) {
    expect(text).not.toMatch(/(?:^|[.!?]\s*)-/u);
    expect(text).not.toMatch(/\s's\s/u);
    expect(text).not.toMatch(/ {2,}/u);
    expect(text).not.toMatch(
      /\b(?:when|where|than|for)\s+(?:'s|capability|setting)\b/iu,
    );
  }
  expect(
    blindCriterion(
      "-cost contained reasoning when 's capability is insufficient",
      rows,
    ),
  ).not.toMatch(/(?:^|[.!?]\s*)-|\s's\s| {2,}/u);
  expect(blindCriterion("strong - coding or reasoning", rows)).not.toMatch(
    /(?:^|[.!?]\s*)-|\s's\s| {2,}/u,
  );
});

test("Jev request is byte-identical across opposite local run histories", async () => {
  await isolateState();
  const accepted = appendStarted("luna-high");
  if (accepted?.kind !== "started")
    expect.unreachable("missing accepted history run");
  append({
    kind: "ended",
    id: accepted.id,
    at: now(),
    exit: 0,
    outcome: "ok",
    report_path: null,
    vendor_session: null,
  });
  append({
    kind: "judged",
    id: accepted.id,
    at: now(),
    decision: "accept",
    note: "accepted history fixture",
  });
  const first = startServer("localized", { localized: 1 });
  await route("open-loop byte guard");
  expect(first.rawBody()).toBeDefined();

  await isolateState();
  const rejected = appendStarted("luna-high");
  if (rejected?.kind !== "started")
    expect.unreachable("missing rejected history run");
  append({
    kind: "ended",
    id: rejected.id,
    at: now(),
    exit: 0,
    outcome: "ok",
    report_path: null,
    vendor_session: null,
  });
  append({
    kind: "judged",
    id: rejected.id,
    at: now(),
    decision: "reject",
    note: "rejected history fixture",
  });
  const second = startServer("localized", { localized: 1 });
  await route("open-loop byte guard");
  expect(second.rawBody()).toBe(first.rawBody());
});

// Ten histories per choice are the no-feedback guard's point; do not shrink this fixture.
test("local accepted and rejected history cannot change the Jev request", async () => {
  const requests: string[] = [];
  for (const decision of ["accept", "reject"] as const) {
    await isolateState();
    const loaded = await loadRoster();
    if (loaded.isErr()) return;
    const start = Temporal.Instant.from(now()).subtract({ seconds: 906 });
    const ended = start.add({ seconds: 306 });
    const history = loaded.value.roster.choice.flatMap((row) =>
      Array.from({ length: 10 }, () => ({
        row: row.id,
        id: `history-${crypto.randomUUID()}`,
      })),
    );
    for (const { row, id } of history) {
      append({
        kind: "started",
        id,
        at: start.toString(),
        ticket: "history fixture",
        writes: [],
        cwd: tmpdir(),
        workspace: tmpdir(),
        row,
        dispatcher_session: null,
        vendor_session: null,
        pid: 0,
      });
      append({
        kind: "ended",
        id,
        at: ended.toString(),
        exit: 0,
        report_path: null,
        vendor_session: null,
        verify: [],
      });
      append({
        kind: "judged",
        id,
        at: now(),
        decision,
        note: "opposite-mix fixture",
      });
    }
    const server = startServer("localized");
    await route("same ticket for every history");
    const serialized = server.rawBody();
    if (serialized === undefined)
      expect.unreachable("serialized Jev request was not captured");
    const request = server.rawRequest();
    if (request === undefined)
      expect.unreachable("parsed Jev request was not captured");
    for (const criterion of Object.values(request.questions.worker.criteria))
      expect(criterion).not.toContain("agx measured");
    requests.push(serialized);
  }
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
});
test("audit retains class probabilities, the bar, qualifying rows, and deterministic selection", async () => {
  await isolateState();
  const server = startServer("localized", { localized: 1 });
  const selected = await route("class audit fixture");
  const journal = routingEvents();
  const decision = journal.events.at(-1);
  const audit = decision?.audit;
  expect(audit?.["input"]).toStrictEqual(server.rawRequest());
  expect(audit?.["input_sha256"]).toBe(
    createHash("sha256")
      .update(server.rawBody() ?? "")
      .digest("hex"),
  );
  expect(audit?.["input_truncated"]).toBe(false);
  expect(audit?.["requirement_class"]).toBe("localized");
  expect(audit?.["tb4_bar"]).toBe(15);
  expect(audit?.["qualifying_rows"]).toContain("terra-low");
  expect(audit?.["selected_row"]).toBe(LOCALIZED_SELECTION);
  expect(typeof audit?.["credit_covered"]).toBe("boolean");
  expect(Array.isArray(audit?.["ordered_candidate_ids"])).toBe(true);
  const orderedCandidateIds = z
    .array(z.string())
    .safeParse(audit?.["ordered_candidate_ids"]);
  expect(orderedCandidateIds.success).toBe(true);
  if (orderedCandidateIds.success)
    expect(orderedCandidateIds.data[0]).toBe(selected.id);
  expect(audit?.["anonymization_map"]).toBeUndefined();
  expect(audit?.["measured_evidence"]).toBeUndefined();
  expect(audit?.["choice_probabilities"]).toStrictEqual({ localized: 1 });
  expect(selected.id).toBe(LOCALIZED_SELECTION);
  expect(
    server.rawRequest()?.questions.worker.criteria["localized"],
  ).toBeDefined();
  const started = appendStarted(selected.id);
  if (started?.kind === "started")
    expect(pickAuditOf(started).audit).toStrictEqual(audit ?? {});
});

test("configured brief limit preserves short briefs and declares line-boundary cuts", async () => {
  await isolateState();
  const config = process.env["AGX_CONFIG"];
  if (config === undefined) expect.unreachable("missing fixture config");
  await writeFile(
    config,
    (await readFile(config, "utf8")).replace(
      /^max_task_chars = .*$/mu,
      "max_task_chars = 6000",
    ),
  );
  const server = startServer("localized");
  const short = "x".repeat(5000);
  await route(short);
  expect(server.rawRequest()?.state).toMatchObject({
    task: short,
    task_truncated: false,
    task_omitted_chars: 0,
  });
  const long = `${"x".repeat(4000)}\n${"y".repeat(3000)}\n`;
  await route(long);
  expect(server.rawRequest()?.state).toMatchObject({
    task: `${"x".repeat(4000)}\n`,
    task_truncated: true,
    task_omitted_chars: 3001,
    task_truncation_notice:
      "The task is truncated; omitted text is not evidence of missing input.",
  });
  expect(routingEvents().events.at(-1)?.audit?.["input_truncated"]).toBe(true);
  expect(server.rawRequest()?.questions.worker.instructions).not.toContain(
    "reason_code",
  );
  const unbroken = "z".repeat(6001);
  await route(unbroken);
  expect(server.rawRequest()?.state).toMatchObject({
    task: "",
    task_truncated: true,
    task_omitted_chars: 6001,
  });
});

test("route contract: the selected row depends on the ticket class, and the choice list Jev sees contains no model rows", async () => {
  await isolateState();
  const selectClass = async (ticketClass: string) => {
    const server = startServer(ticketClass);
    const row = await route(`ticket-class:${ticketClass}`);
    const request = server.rawRequest();
    const criteria = request?.questions.worker.criteria ?? {};
    expect(typeof criteria["mechanical"]).toBe("string");
    expect(typeof criteria["localized"]).toBe("string");
    expect(typeof criteria["cross_module"]).toBe("string");
    expect(Object.keys(criteria).some((id) => id.startsWith("model_"))).toBe(
      false,
    );
    expect(request?.state).not.toHaveProperty("published_task_metrics");
    return row.id;
  };
  const mechanical = await selectClass("mechanical");
  await isolateState();
  const localized = await selectClass("localized");
  await isolateState();
  const crossModule = await selectClass("cross_module");
  expect(mechanical).toMatch(/^luna-/u);
  expect(localized).toBe(LOCALIZED_SELECTION);
  expect(crossModule).toBe("terra-high");
  expect(new Set([mechanical, localized, crossModule]).size).toBe(3);
});

test("bar_unmet audits and selects the highest TB4 row inside the published time box", async () => {
  const { root } = await isolateState();
  const catalogPath = join(root, "catalog.toml");
  await writeFile(
    catalogPath,
    (await readFile(catalogPath, "utf8"))
      .replaceAll(/^tb4 = .*$/gmu, "tb4 = 0")
      .replace(/(id = "terra-high"[\s\S]*?\ntb4 = )0/u, "$1 10"),
  );
  const server = startServer("cross_module", { cross_module: 1 }, catalogPath);
  const selected = await route("unmet bar fixture", [], 600, [], {
    catalogPath,
  });
  const audit = routingEvents().events.at(-1)?.audit;
  expect(selected.id).toBe("terra-high");
  expect(audit?.["requirement_class"]).toBe("cross_module");
  expect(audit?.["tb4_bar"]).toBe(40);
  expect(audit?.["qualifying_rows"]).toStrictEqual([]);
  expect(audit?.["bar_unmet"]).toBe(true);
  expect(audit?.["selected_row"]).toBe(selected.id);
  expect(server.calls()).toBe(1);
});

test("Jev transport failure is refused naming the failed request, with no default row", async () => {
  await isolateState();
  process.env["JEV_URL"] = "http://127.0.0.1:1/unreachable";
  const { message, event } = await expectRefusal("unreachable Jev fixture");
  expect(message).toStartWith("route refused: Jev request failed: ");
  expect(message).toContain("no row is substituted");
  expect(event?.source).toBe("refused-request-failed");
  expect(event?.audit?.["request_failure"]).not.toBeNull();
  expect(Object.hasOwn(loadedRosterShape(await loadRoster()), "default")).toBe(
    false,
  );
});

test("a missing Jev key is refused on one line that ends with the command storing it", async () => {
  const { root } = await isolateState();
  delete process.env["TYPESAFE_API_KEY"];
  const priorPath = process.env["PATH"];
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  // Replays fnox 1.50.0: `get` on a machine whose global config has no such secret; one provider.
  await writeFile(
    join(bin, "fnox"),
    "#!/bin/sh\nif [ \"$1\" = provider ]; then echo age; exit 0; fi\necho \"Error: fnox::secret::not_found (https://fnox.jdx.dev)\n\n  × Secret 'TYPESAFE_API_KEY' not found in profile 'default'\" >&2\nexit 1\n",
    { mode: 0o755 },
  );
  process.env["PATH"] = `${bin}:${priorPath ?? ""}`;
  const refused = await expectRefusal("missing key fixture").finally(() => {
    process.env["PATH"] = priorPath;
  });
  expect(refused.message).toContain("fnox config has no TYPESAFE_API_KEY; ");
  expect(refused.message).toContain("no row is substituted");
  expect(refused.message).toEndWith(
    "; recover: fnox set -g TYPESAFE_API_KEY --provider age\n",
  );
  expect(refused.event?.source).toBe("refused-request-failed");
});

test("a valid Jev pick is selected and recorded as before", async () => {
  await isolateState();
  startServer("localized", { localized: 0.8, mechanical: 0.2 });
  const selected = await route("valid pick fixture");
  const event = routingEvents().events.at(-1);
  expect(event?.row).toBe(selected.id);
  expect(event?.source).toBe("jev-classified");
  expect(event?.outcome).toBe("selected");
  expect(event?.audit?.["selection_mode"]).toBe("class");
  expect(event?.audit?.["requirement_class"]).toBe("localized");
});

const auditFields = [
  "decision_id",
  "ticket_path",
  "ticket_sha256",
  "input",
  "input_sha256",
  "input_truncated",
  "filters",
  "capability_tags",
  "timeout_class",
  "pick_temperature",
  "selection_mode",
  "policy_version",
  "catalog_version",
  "jev_model_version",
  "raw_reply",
  "outcome_kind",
  "usage_id",
];

for (const choice of ["localized", "not-a-class"]) {
  test(`audit field coverage for ${choice}`, async () => {
    await isolateState();
    startServer(choice);
    await route(
      "fixture",
      [],
      600,
      [],
      {},
      { path: "/fixture/ticket.md", sha256: "fixture-hash" },
      { capacityRetry: true, timeoutMs: 2000 },
    );
    const decision = routingEvents().events.at(-1);
    for (const field of auditFields)
      expect(Object.hasOwn(decision?.audit ?? {}, field)).toBe(true);
    expect(decision?.audit?.["raw_reply"]).toContain(choice);
    expect(decision?.audit?.["ticket_path"]).toBe("/fixture/ticket.md");
    expect(JSON.stringify(decision)).not.toContain("TYPESAFE_API_KEY");
  });
}

test("refusal and pre-start failure retain full audit fields without a started receipt", async () => {
  await isolateState();
  startServer("localized");
  const modulePath = new URL("../../src/next/route.ts", import.meta.url)
    .pathname;
  for (const masked of [[], ["all"]]) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import {route} from ${JSON.stringify(modulePath)}; import {loadRoster} from ${JSON.stringify(new URL("../../src/roster/index.ts", import.meta.url).pathname)}; const loaded = await loadRoster(); const masked = ${JSON.stringify(masked)}.length && loaded.isOk() ? loaded.value.roster.choice.map(row => row.id) : []; await route("fixture", [], 600, masked, {}, {path:"/fixture/ticket.md", sha256:"fixture-hash", launch:true}); process.exit(1);`,
      ],
      {
        env: {
          ...subprocessEnvironment(),
          ...(process.env["JEV_URL"] === undefined
            ? {}
            : { JEV_URL: process.env["JEV_URL"] }),
          TYPESAFE_API_KEY: "routing-fixture-secret",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const [exit] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit).toBe(masked.length === 0 ? 1 : 2);
    const event = routingEvents().events.at(-1);
    expect(event?.outcome).toBe(
      masked.length === 0 ? "pre-start failure" : "refusal",
    );
    // A pre-start failure row references its decision; the full audit is
    // stored once, on the pick row carrying the same decision_id.
    const decisionId = event?.audit?.["decision_id"];
    const stored = routingEvents().events.find(
      (row) =>
        row.audit?.["decision_id"] === decisionId &&
        row.audit?.["input"] !== undefined,
    );
    if (masked.length === 0)
      expect(event?.audit).toStrictEqual({
        decision_id: decisionId,
        outcome_kind: "held",
        exit: 1,
      });
    for (const field of auditFields)
      expect(Object.hasOwn(stored?.audit ?? {}, field)).toBe(true);
  }
});

test("route: ticket min_effort removes rows below it", async () => {
  await isolateState();
  startServer("localized");
  const picked = await route(
    "floor",
    [],
    600,
    [],
    {},
    { path: "/ticket", sha256: "hash", min_effort: "high" },
  );
  expect(["high", "xhigh", "max"]).toContain(picked.effort);
  const filters = z
    .array(
      z.object({
        reason: z.string(),
        removed: z.array(z.unknown()),
        after: z.array(z.string()),
      }),
    )
    .safeParse(routingEvents().events.at(-1)?.audit?.["filters"]);
  expect(filters.success).toBe(true);
  if (!filters.success) return;
  const filter = filters.data.find(
    (entry) => entry.reason === "ticket min_effort",
  );
  expect(filter?.removed.length).toBeGreaterThan(0);
  expect(filter?.after).toContain(picked.id);
});

test("route: unknown min_effort is rejected", async () => {
  await isolateState();
  const result = await route(
    "floor",
    [],
    600,
    [],
    {},
    { path: "/ticket", sha256: "hash", min_effort: "ultra" },
    { capacityRetry: true, timeoutMs: 1000 },
  );
  expect(result.kind).toBe("refused");
  if (result.kind === "refused")
    expect(result.message).toContain("low, medium, high, xhigh, max");
});

test("route: no row at or above min_effort refuses", async () => {
  await isolateState();
  const roster = await loadRoster();
  if (roster.isErr()) expect.unreachable(roster.error.message);
  const masked = roster.value.roster.choice
    .filter((row) => row.effort === "max")
    .map((row) => row.id);
  const result = await route(
    "floor",
    [],
    600,
    masked,
    {},
    { path: "/ticket", sha256: "hash", min_effort: "max" },
    { capacityRetry: true, timeoutMs: 1000 },
  );
  expect(result.kind).toBe("refused");
  if (result.kind === "refused") expect(result.message).toContain("min_effort");
});

const sentences = (text: string) =>
  new Set(text.split(/(?<=\.)\s+/u).map((part) => part.trim()));

test("class criteria are pairwise distinct: no shared sentence, each states its own condition", async () => {
  await isolateState();
  const server = startServer("localized", { localized: 1 });
  await route("class criteria fixture");
  const criteria = server.request()?.questions.worker.criteria ?? {};
  const classes = ["mechanical", "localized", "cross_module"] as const;
  for (const [index, first] of classes.entries())
    for (const second of classes.slice(index + 1)) {
      expect(criteria[first]).not.toBe(criteria[second]);
      const other = sentences(criteria[second] ?? "");
      expect(
        [...sentences(criteria[first] ?? "")].filter((part) => other.has(part)),
      ).toStrictEqual([]);
    }
});

test("writes and verify reach Jev in the task text after the prose", async () => {
  await isolateState();
  const server = startServer("mechanical", { mechanical: 1 });
  const parsed = parseNextTicket(
    `+++\nschema = 2\nname = "tidy-request"\nwrites = ["tools/agx-worker/src/next/route.ts"]\noutcome = "tidy the Jev request"\nverify = ["bun check"]\n[proposition]\nid = "TIDY-1"\nclaim = "the Jev request carries writes and verify"\nrefuted_by = "writes or verify is missing from the task text"\n+++\nRemove the dead request fields.\n`,
  );
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  await route(
    routingBrief(parsed.ticket, "Remove the dead request fields.\n"),
    parsed.ticket.capabilities,
    parsed.ticket.timeout_s,
  );
  const task = server.request()?.state.task ?? "";
  expect(task).toContain('writes: ["tools/agx-worker/src/next/route.ts"]');
  expect(task).toContain('verify: ["bun check"]');
  expect(task.indexOf("Remove the dead request fields.")).toBeLessThan(
    task.indexOf("writes: "),
  );
  expect(task.indexOf("writes: ")).toBeLessThan(task.indexOf("verify: "));
});

test("ticket min_class raises the class Jev chose, never lowers it, and both are audited", async () => {
  await isolateState();
  startServer("mechanical");
  const raised = await route(
    "min-class raise",
    [],
    600,
    [],
    {},
    { path: "/t.md", sha256: "", min_class: "cross_module" },
  );
  expect(raised.id).toBe("terra-high");
  expect(routingEvents().events.at(-1)?.audit).toMatchObject({
    jev_requirement_class: "mechanical",
    min_class: "cross_module",
    requirement_class: "cross_module",
    tb4_bar: 40,
    bar_unmet: false,
  });
  await isolateState();
  startServer("cross_module");
  const kept = await route(
    "min-class keep",
    [],
    600,
    [],
    {},
    { path: "/t.md", sha256: "", min_class: "mechanical" },
  );
  expect(kept.id).toBe("terra-high");
  expect(routingEvents().events.at(-1)?.audit).toMatchObject({
    jev_requirement_class: "cross_module",
    min_class: "mechanical",
    requirement_class: "cross_module",
  });
});

test("an unmet ticket min_class refuses instead of falling back to a lower row, and an unknown value is refused", async () => {
  const { root } = await isolateState();
  const catalogPath = join(root, "catalog.toml");
  await writeFile(
    catalogPath,
    (await readFile(catalogPath, "utf8")).replaceAll(
      /^tb4 = .*$/gmu,
      "tb4 = 0",
    ),
  );
  const server = startServer("mechanical", { mechanical: 1 }, catalogPath);
  const unmet = await route(
    "min-class unmet",
    [],
    600,
    [],
    { catalogPath },
    { path: "/t.md", sha256: "", min_class: "cross_module" },
    { capacityRetry: true, timeoutMs: 10_000 },
  );
  expect(unmet).toMatchObject({ kind: "refused" });
  expect(JSON.stringify(unmet)).toContain(
    "no roster row meets ticket min_class cross_module (TB4 bar 40)",
  );
  expect(routingEvents().events.at(-1)?.audit).toMatchObject({
    min_class: "cross_module",
    bar_unmet: true,
    qualifying_rows: [],
  });
  expect(server.calls()).toBe(1);
  const unknown = await route(
    "min-class unknown",
    [],
    600,
    [],
    { catalogPath },
    { path: "/t.md", sha256: "", min_class: "hard" },
    { capacityRetry: true, timeoutMs: 10_000 },
  );
  expect(unknown).toMatchObject({ kind: "refused", exitCode: 2 });
  expect(JSON.stringify(unknown)).toContain("min_class must be one of");
  expect(server.calls()).toBe(1);
});

test("a close class call prints one min_class hint without changing the row, and a declared floor silences it", async () => {
  const stderrOf = async (
    probabilities: Record<string, number>,
    ticket: { path: string; sha256: string; min_class?: string } | null,
  ) => {
    await isolateState();
    startServer("mechanical", probabilities);
    const written = spyOn(process.stderr, "write").mockImplementation(
      () => true,
    );
    const row = await route("close call", [], 600, [], {}, ticket);
    const text = written.mock.calls.map((call) => String(call[0])).join("");
    written.mockRestore();
    return {
      row: row.id,
      text,
      margin: routingEvents().events.at(-1)?.audit?.["top_margin"],
    };
  };
  const plain = { path: "/t.md", sha256: "" };
  const close = await stderrOf({ mechanical: 0.5, localized: 0.36 }, plain);
  const clear = await stderrOf({ mechanical: 0.6, localized: 0.3 }, plain);
  const floored = await stderrOf(
    { mechanical: 0.5, localized: 0.36 },
    { ...plain, min_class: "mechanical" },
  );
  expect(close.text).toContain(
    "requirement class is a close call: mechanical over localized by 0.14 (below 0.15)",
  );
  expect(close.text).toContain("set min_class in the ticket");
  expect(close.margin).toBeCloseTo(0.14);
  expect(clear.text).not.toContain("close call");
  expect(clear.margin).toBeCloseTo(0.3);
  expect(floored.text).not.toContain("close call");
  expect(close.row).toBe(clear.row);
  expect(close.row).toBe(floored.row);
});

test("a return with a small lead is set aside and the likeliest class routes; a clear return still refuses", async () => {
  const routed = async (
    choice: string,
    probabilities: Record<string, number>,
  ) => {
    await isolateState();
    startServer(choice, probabilities);
    const written = spyOn(process.stderr, "write").mockImplementation(
      () => true,
    );
    const result = await route(
      "set-aside return",
      [],
      600,
      [],
      {},
      { path: "/t.md", sha256: "" },
      { capacityRetry: true, timeoutMs: 10_000 },
    );
    const text = written.mock.calls.map((call) => String(call[0])).join("");
    written.mockRestore();
    return { result, text, audit: routingEvents().events.at(-1)?.audit };
  };
  // The three distributions recorded for the six refused reader-diff211 decisions.
  const recorded = [
    {
      mechanical: 0.24,
      localized: 0.21,
      cross_module: 0.08,
      split: 0.02,
      uncheckable: 0.09,
      contradiction: 0.36,
    },
    {
      mechanical: 0.25,
      localized: 0.24,
      cross_module: 0.13,
      split: 0.03,
      uncheckable: 0.08,
      contradiction: 0.27,
    },
    {
      mechanical: 0.22,
      localized: 0.26,
      cross_module: 0.13,
      split: 0.03,
      uncheckable: 0.09,
      contradiction: 0.27,
    },
  ];
  const likeliest = ["mechanical", "mechanical", "localized"];
  for (const [index, probabilities] of recorded.entries()) {
    const run = await routed("contradiction", probabilities);
    expect(run.result).toMatchObject({ kind: "selected" });
    expect(run.audit).toMatchObject({
      set_aside_return: "contradiction",
      jev_requirement_class: likeliest[index],
    });
    expect(run.text).toContain(`return contradiction set aside`);
    expect(run.text).toContain(`routing as ${likeliest[index]}`);
  }
  // Among the classes alone the second recorded case is itself a close call: both lines print.
  const both = await routed("contradiction", recorded[1] ?? {});
  expect(both.text).toContain("requirement class is a close call");
  expect(both.text).toContain("mechanical over localized by 0.01");
  for (const reason of ["split", "uncheckable", "contradiction"]) {
    const near = await routed(reason, { mechanical: 0.4, [reason]: 0.5 });
    expect(near.result).toMatchObject({ kind: "selected" });
    expect(near.audit?.["set_aside_return"]).toBe(reason);
    expect(near.audit?.["set_aside_margin"]).toBeCloseTo(0.1);
    const clear = await routed(reason, { mechanical: 0.3, [reason]: 0.6 });
    expect(clear.result).toMatchObject({ kind: "refused", exitCode: 2 });
    expect(clear.audit?.["set_aside_return"]).toBeNull();
    expect(clear.audit?.["selection_mode"]).toBe("refusal");
  }
});

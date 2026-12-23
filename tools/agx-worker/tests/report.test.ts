import { Result } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@agx/shared/zod.ts";
import { decodedJson } from "#tests/decode.ts";
import { createTempTracker } from "#tests/temp.ts";

const tempDirs = createTempTracker();
const registerTempDir = tempDirs.register;
afterAll(tempDirs.assertRemoved);
import {
  EMPTY_FINAL_MESSAGE,
  managerReport,
  parseReport,
  ReportMissing,
  receiptReportInput,
  interimReturnWriter,
  parseReturn,
  renderReport,
  reportJsonSchema,
  withReportInstruction,
  WorkerReport,
} from "#src/report.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const GOOD: WorkerReport = {
  summary: "s",
  changes: [{ path: "a.ts", what: "w" }],
  checks: [{ cmd: "bun test", exit: 0, result: "ok" }],
  for_coordinator: ["run it"],
  open: [],
};

const interimMessage = (text: string): string =>
  `\`\`\`agx-return\n${JSON.stringify({ interim: true, findings: [{ text }], evidence: [], impact_on_brief: "none", proposed_next: "continue", artifacts: [] })}\n\`\`\``;

describe("report", () => {
  test("stream interim journal retains checkpoints once and parsing chooses the last RETURN", async () => {
    const scratch = registerTempDir(
      mkdtempSync(join(tmpdir(), `agx-test-${process.pid}-interim-journal-`)),
    );
    roots.push(scratch);
    const path = join(scratch, "worker", "interim.jsonl");
    const record = {
      findings: [],
      evidence: [],
      impact_on_brief: "none",
      proposed_next: "continue",
      artifacts: [],
    };
    const first = `\`\`\`agx-return\n${JSON.stringify({ ...record, interim: true })}\n\`\`\``;
    const final = `\`\`\`agx-return\n${JSON.stringify(record)}\n\`\`\``;
    const recordInterim = interimReturnWriter(path);
    await recordInterim(first);
    await recordInterim(first);
    await recordInterim(final);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    expect(parseReturn(`${first}\n${final}`)).toStrictEqual({
      kind: "valid",
      record,
    });
    expect(parseReturn(`${final}\n${first}`)).toStrictEqual({
      kind: "valid",
      record: { ...record, interim: true },
    });
  });
  test("queued async checkpoints flush in order before worker exit", async () => {
    const scratch = registerTempDir(
      mkdtempSync(join(tmpdir(), `agx-test-${process.pid}-interim-flush-`)),
    );
    roots.push(scratch);
    const path = join(scratch, "worker", "interim.jsonl");
    const first = interimMessage("first");
    const second = interimMessage("second");
    const record = interimReturnWriter(path);
    const writes = [record(first), record(first), record(second)];
    await record.flush();
    await Promise.all(writes);
    expect(readFileSync(path, "utf8").trim().split("\n")).toStrictEqual([
      JSON.stringify({ last_message: first }),
      JSON.stringify({ last_message: second }),
    ]);
  });
  test("RETURN accepts an optional boolean interim marker and rejects other values", () => {
    const record = {
      findings: [],
      evidence: [],
      impact_on_brief: "none",
      proposed_next: "continue",
      artifacts: [],
    };
    const fenced = (interim: unknown): string =>
      `\`\`\`agx-return\n${JSON.stringify({ ...record, interim })}\n\`\`\``;
    expect(parseReturn(fenced(true))).toStrictEqual({
      kind: "valid",
      record: { ...record, interim: true },
    });
    expect(parseReturn(fenced(false))).toStrictEqual({
      kind: "valid",
      record: { ...record, interim: false },
    });
    expect(parseReturn(fenced("true")).kind).toBe("invalid");
    expect(withReportInstruction("work")).toContain('set "interim": true');
  });
  test("a JSON message, a fenced one and a structured value all validate", () => {
    const text = JSON.stringify(GOOD);
    expect(parseReport(undefined, text)).toStrictEqual(
      Result.ok({ report: GOOD, warnings: [] }),
    );
    expect(parseReport(undefined, `\`\`\`json\n${text}\n\`\`\``).isOk()).toBe(
      true,
    );
    expect(parseReport(GOOD, "").isOk()).toBe(true);
  });

  test("uses the last complete valid report and warns about trailing text", () => {
    const earlier = { ...GOOD, summary: "earlier" };
    const message = `${JSON.stringify(earlier)}\n${JSON.stringify(GOOD)}\nextra text`;
    expect(parseReport(undefined, message)).toStrictEqual(
      Result.ok({
        report: GOOD,
        warnings: ["trailing text after report JSON: extra text"],
      }),
    );
  });

  test("parses the tagged RETURN record from a final message", () => {
    const record = {
      findings: [{ text: "Premise is false", fleet: true }],
      evidence: ["tests/a.test.ts"],
      impact_on_brief: "The requested method cannot establish the claim",
      proposed_next: "Choose between the two approaches",
      artifacts: ["notes.md"],
    };
    const message = `${JSON.stringify(GOOD)}\n\n\`\`\`agx-return\n${JSON.stringify(record)}\n\`\`\``;
    expect(parseReturn(message)).toStrictEqual({ kind: "valid", record });
    expect(parseReport(undefined, message)).toStrictEqual(
      Result.ok({ report: GOOD, warnings: [] }),
    );
  });

  test("names malformed RETURN blocks", () => {
    const parsed = parseReturn('```agx-return\n{"findings":[]}\n```');
    expect(parsed.kind).toBe("invalid");
    expect(
      parsed.kind === "invalid" ? parsed.error : "unexpected valid return",
    ).toContain("agx-return block has the wrong shape");
  });

  test("empty, non-JSON and wrong-shape messages are errors that say which", () => {
    const empty = parseReport(undefined, "  ");
    expect(empty).toStrictEqual(
      Result.err(
        new ReportMissing({ message: "the worker's final message is empty" }),
      ),
    );
    const prose = parseReport(undefined, "finished the task");
    expect(prose.isErr() && prose.error.message).toContain(
      "the final message is not JSON",
    );
    const shape = parseReport(undefined, '{"summary":1}');
    expect(shape.isErr() && shape.error.message).toContain("wrong shape");
    expect(shape.isErr() && shape.error.message).toContain("summary");
  });

  test("a wrapper receipt without a final message is an empty message, not a wrong shape", () => {
    // What claude-session relayed on 2026-11-23 when Claude stopped at 60 turns mid-task.
    const receipt = {
      exit_code: 1,
      timed_out: false,
      session_id: "s",
      subtype: "error_max_turns",
      num_turns: 60,
    };
    const input = receiptReportInput(receipt, JSON.stringify(receipt));
    expect(parseReport(input.structured, input.message)).toStrictEqual(
      Result.err(new ReportMissing({ message: EMPTY_FINAL_MESSAGE })),
    );
    // A worker that prints its report as its last line has no wrapper receipt around it.
    const direct = receiptReportInput({}, JSON.stringify(GOOD));
    expect(parseReport(direct.structured, direct.message)).toStrictEqual(
      Result.ok({ report: GOOD, warnings: [] }),
    );
  });

  test("the manager's report names the vendor turn limit and what to change", () => {
    const observed = {
      outcome: "refused",
      timedOut: false,
      exit: 1,
      changedPaths: ["a.ts"],
      progress: undefined,
      interim: undefined,
      verify: [],
    };
    const limited = managerReport(
      { ...observed, vendorStop: { kind: "error_max_turns", turns: 60 } },
      EMPTY_FINAL_MESSAGE,
    );
    expect(limited.summary).toContain(
      "stopped at the vendor turn limit after 60 turns without a final message",
    );
    expect(limited.for_coordinator.join("\n")).toContain(
      "claude_run.max_turns",
    );
    expect(limited.observed["vendor_stop"]).toStrictEqual({
      kind: "error_max_turns",
      turns: 60,
    });
    const other = managerReport(
      {
        ...observed,
        vendorStop: { kind: "error_during_execution", turns: undefined },
      },
      EMPTY_FINAL_MESSAGE,
    );
    expect(other.summary).toContain(
      "ended with exit 1 (vendor result error_during_execution)",
    );
    const plain = managerReport(observed, EMPTY_FINAL_MESSAGE);
    expect(plain.summary).toContain("ended with exit 1 without");
    expect(plain.for_coordinator).toHaveLength(1);
  });

  test("the JSON schema is strict and the instruction carries the shape", () => {
    const schema = decodedJson(
      z.looseObject({
        required: z.array(z.string()),
        additionalProperties: z.literal(false),
      }),
      reportJsonSchema(),
    );
    expect(schema["$schema"]).toBe("http://json-schema.org/draft-07/schema#");
    expect(schema.required).toStrictEqual([
      "summary",
      "changes",
      "checks",
      "for_coordinator",
      "open",
    ]);
    const prompt = withReportInstruction("Do it.\n");
    expect(prompt.startsWith("Do it.\n\n## Final report (required)")).toBe(
      true,
    );
    expect(prompt).toContain('"for_coordinator": [string]');
    expect(prompt).toContain(
      "contradicts the brief's premise, scope or method",
    );
    expect(prompt).toContain(
      "diverging outcomes the dispatcher should choose between",
    );
    expect(prompt).toContain("you are told the time box is ending");
    expect(prompt).toContain("`agx-return`");
  });

  test("renderReport prints every section, even empty ones", () => {
    const out = renderReport({ ...GOOD, changes: [] });
    for (const h of [
      "## Summary",
      "## Changes",
      "## Checks",
      "## For the coordinator",
      "## Open",
    ])
      expect(out).toContain(h);
    expect(out).toContain("(none)");
    expect(out).toContain("[exit 0] bun test — ok");
  });
});

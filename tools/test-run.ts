#!/usr/bin/env bun
// The gate's test runner. Each test file runs as its own `bun test` process; how many run at
// once follows the processor each used last time (see runAll).
//
// The gate fails when a test file fails, and on nothing else. A stuck test is stopped by the
// test timeout (HANG_DETECTION_MS in tools/shared/src/test-tmp.ts), which says nothing about speed.
//
// Under .agent-state/test-run/ the runner leaves, for the last run:
//   - failed/<file>.txt: the full output of each failing file, so a failure can be examined;
//   - cpu.json: each file's CPU time in milliseconds (the test process and every child it
//     waited for). It is a record, not a judgement: CPU time rose with the machine's load, by
//     about 15% for the suite and up to 3 times for a small file.
//   - wall.json: when each file started (milliseconds after the run began) and how long it took
//     by the clock. A record too. With cpu.json it shows what bounds the run: a file whose
//     clock time far exceeds its CPU time was waiting, not computing. The next run reads it
//     only to start the longest files first.
import { mkdir, rm } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { jsonOf, z } from "@agx/shared/zod.ts";
import { contentOf, passedOf, writePassed } from "#tools/passed.ts";
import { REPO_ROOT } from "@agx/shared/repo-root.ts";

const root = REPO_ROOT;
const recordDir = join(root, ".agent-state/test-run");
const cpuPath = join(recordDir, "cpu.json");
const wallPath = join(recordDir, "wall.json");
const failedDir = join(recordDir, "failed");

const Cpu = jsonOf(z.record(z.string(), z.number()));
const Wall = jsonOf(
  z.record(z.string(), z.object({ start_ms: z.number(), wall_ms: z.number() })),
);

async function testFiles(): Promise<string[]> {
  const files: string[] = [];
  const glob = new Bun.Glob("**/*.{test,spec}.{ts,tsx,js,jsx}");
  for await (const file of glob.scan({ cwd: root, onlyFiles: true }))
    if (!/(?:^|\/)(?:node_modules|\.jj|\.git)\//u.test(file)) files.push(file);
  return files.toSorted();
}

type Outcome = {
  file: string;
  exit: number;
  cpuMs: number;
  startMs: number;
  wallMs: number;
  output: string;
};

// A loop that never yields also stops the clock of the test's own timeout; without this the run ends without naming the file.
const FILE_MS_MAX = 900_000;

// A process that the file leaves behind can hold its output open for ever: this long after its end the file is named instead.
const OUTPUT_MS_MAX = 10_000;

/** What a stream gave until its end, or until `givenUp` resolves. */
async function textUntil(
  stream: ReadableStream<Uint8Array>,
  givenUp: Promise<"given up">,
): Promise<{ text: string; ended: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const next = await Promise.race([reader.read(), givenUp]);
    if (next === "given up") return { text, ended: false };
    if (next.done) return { text, ended: true };
    text += decoder.decode(next.value, { stream: true });
  }
}

async function runFile(file: string, runStarted: number): Promise<Outcome> {
  const fileStarted = performance.now();
  const child = Bun.spawn([process.execPath, "test", `./${file}`], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: FILE_MS_MAX,
    killSignal: "SIGKILL",
  });
  const givenUp = child.exited.then(async () => {
    await Bun.sleep(OUTPUT_MS_MAX);
    return "given up" as const;
  });
  const [exit, out, err] = await Promise.all([
    child.exited,
    textUntil(child.stdout, givenUp),
    textUntil(child.stderr, givenUp),
  ]);
  const notes = [
    ...(child.signalCode === "SIGKILL"
      ? [`${file} was stopped after ${FILE_MS_MAX / 60_000} minutes\n`]
      : []),
    ...(out.ended && err.ended
      ? []
      : [`${file} left a process running that holds its output open\n`]),
  ];
  // Bun 1.4 returns the CPU time as a bigint number of microseconds.
  const cpuMicros = child.resourceUsage()?.cpuTime.total ?? 0;
  return {
    file,
    exit: notes.length > 0 && exit === 0 ? 1 : exit,
    cpuMs: Math.round(Number(BigInt(cpuMicros)) / 1000),
    startMs: Math.round(fileStarted - runStarted),
    wallMs: Math.round(performance.now() - fileStarted),
    output: [out.text + err.text, ...notes].join("\n"),
  };
}

/**
 * Runs the files in order, keeping the processors they are expected to use at `width` or fewer.
 * `share(file)` is the fraction of one processor the file used last time (1 when unknown), so
 * a file that mostly waits does not hold a place that a computing file needs. At most
 * `2 * width` files run at once, whatever their shares.
 */
async function runAll(
  files: string[],
  width: number,
  share: (file: string) => number,
): Promise<Outcome[]> {
  const runStarted = performance.now();
  const queue = [...files];
  const running = new Set<string>();
  const outcomes: Outcome[] = [];
  const fits = (file: string): boolean =>
    running.size === 0 ||
    (running.size < 2 * width &&
      [...running].reduce((sum, other) => sum + share(other), share(file)) <=
        width);
  await new Promise<void>((done) => {
    const fill = (): void => {
      for (
        let file = queue[0];
        file !== undefined && fits(file);
        file = queue[0]
      ) {
        const started = file;
        queue.shift();
        running.add(started);
        const settle = (outcome: Outcome): void => {
          outcomes.push(outcome);
          running.delete(started);
          fill();
        };
        runFile(started, runStarted).then(settle, (error: unknown) => {
          settle({
            file: started,
            exit: 1,
            cpuMs: 0,
            startMs: 0,
            wallMs: 0,
            output: `the runner could not run this file: ${String(error)}\n`,
          });
        });
      }
      if (queue.length === 0 && running.size === 0) done();
    };
    fill();
  });
  return outcomes;
}

const recorded = async <T>(
  path: string,
  schema: { safeParse: (text: string) => { success: boolean; data?: T } },
): Promise<T | undefined> => {
  const file = Bun.file(path);
  return (await file.exists())
    ? schema.safeParse(await file.text()).data
    : undefined;
};
const known = (await recorded(wallPath, Wall)) ?? {};
const knownCpu = (await recorded(cpuPath, Cpu)) ?? {};
const cost = (file: string): number =>
  known[file]?.wall_ms ?? Number.POSITIVE_INFINITY;
// The file's CPU time over its clock time in the last run: 1 for a file that only computes,
// near 0 for one that waits. Never below 0.1, so a wrong record cannot start everything at once.
const share = (file: string): number => {
  const wallMs = known[file]?.wall_ms;
  const cpuMs = knownCpu[file];
  if (wallMs === undefined || cpuMs === undefined || wallMs <= 0) return 1;
  return Math.min(1, Math.max(0.1, cpuMs / wallMs));
};
// Longest by the clock first, unknown files before all: a file started at second 280 that waits
// 60 s ends the run at 340 whatever else is done. Ordering by CPU time put exactly such files
// last (three files that wait out a 60 s time box on 2 s of CPU ended the run of 2026-11-26).
const content = contentOf("@");
const before = await passedOf(content);
// `--shard 2/5` takes the second of five parts, one for each machine of the Test workflow. A new machine has no record of
// times, so the size of a file stands for them: the largest first, each to the part that has least.
const { shard = "1/1" } = parseArgs({
  options: { shard: { type: "string" } },
}).values;
const [part = 0, parts = 0] = shard.split("/").map(Number);
if (!(
  Number.isInteger(part) &&
  Number.isInteger(parts) &&
  part >= 1 &&
  part <= parts
)) {
  process.stderr.write(
    `--shard ${shard}: expected <part>/<parts>, for example 2/5\n`,
  );
  process.exit(2);
}
const everyFile = await testFiles();
const bytes = new Map(
  everyFile.map((file) => [file, Bun.file(join(root, file)).size]),
);
const sizeOf = (file: string): number => bytes.get(file) ?? 0;
const load = Array.from({ length: parts }, () => 0);
const mine = new Set<string>();
for (const file of everyFile.toSorted((a, b) => sizeOf(b) - sizeOf(a))) {
  const least = load.indexOf(Math.min(...load));
  load[least] = (load[least] ?? 0) + sizeOf(file);
  if (least === part - 1) mine.add(file);
}
const all = everyFile.filter((file) => mine.has(file));
const files = all
  .filter((file) => !before.includes(file))
  .toSorted((a, b) =>
    cost(a) === cost(b) ? a.localeCompare(b) : cost(b) - cost(a),
  );
if (files.length < all.length)
  process.stdout.write(
    `${all.length - files.length} test files have passed on this content; running the other ${files.length}\n`,
  );
const started = performance.now();
const outcomes = await runAll(
  files,
  Math.max(1, Math.floor((cpus().length + 1) / 2)),
  share,
);
const failed = outcomes.filter((outcome) => outcome.exit !== 0);

// An edit during the run means that nobody knows which content each file saw.
if (contentOf("@") === content)
  await writePassed(
    content,
    all.filter((file) => failed.every((one) => one.file !== file)),
  );

await rm(failedDir, { recursive: true, force: true });
for (const outcome of failed) {
  const path = join(failedDir, `${outcome.file}.txt`);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, outcome.output);
  process.stdout.write(
    `\n--- ${outcome.file} (exit ${outcome.exit}); output kept at ${relative(root, path)}\n${outcome.output}`,
  );
}
await mkdir(recordDir, { recursive: true });
/** This run's numbers over the last ones: a run of the failed files alone must not forget how long the others take. */
const merged = <T>(last: Record<string, T>, now: [string, T][]): string => {
  const current = new Map([...Object.entries(last), ...now]);
  return `${JSON.stringify(
    Object.fromEntries(
      all.flatMap((file) => {
        const value = current.get(file);
        return value === undefined ? [] : [[file, value]];
      }),
    ),
    null,
    2,
  )}\n`;
};
await Bun.write(
  cpuPath,
  merged(
    knownCpu,
    outcomes.map((outcome) => [outcome.file, outcome.cpuMs]),
  ),
);
await Bun.write(
  wallPath,
  merged(
    known,
    outcomes.map((outcome) => [
      outcome.file,
      { start_ms: outcome.startMs, wall_ms: outcome.wallMs },
    ]),
  ),
);
const fileWallS = Math.round(
  outcomes.reduce((sum, outcome) => sum + outcome.wallMs, 0) / 1000,
);
const cpuTotalS = Math.round(
  outcomes.reduce((sum, outcome) => sum + outcome.cpuMs, 0) / 1000,
);
process.stdout.write(
  `\n${outcomes.length} test files, ${failed.length} failed, ${Math.round((performance.now() - started) / 1000)} s wall, ${cpuTotalS} s CPU, ${fileWallS} s summed over files by the clock (per file: ${relative(root, cpuPath)}, ${relative(root, wallPath)})\n`,
);
process.exit(failed.length > 0 ? 1 : 0);

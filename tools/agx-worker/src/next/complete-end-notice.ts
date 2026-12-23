import { Result } from "better-result";
import {
  hardExitSlackMs,
  sendEndNotice,
  waitForParentExit,
  type EndNotice,
  type EndNoticeRequest,
} from "#src/next/end-notice.ts";
import { append, flushRunPublications, now } from "#src/next/store.ts";

/** Internal detached worker: deliver only after the run process has exited. */
export async function completeEndNotice(
  input: EndNoticeRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EndNotice> {
  const deadlineAt = performance.now() + input.deadlineMs;
  let recorded = false;
  // Last resort: whatever the transport does, this process ends by its deadline.
  const hard = setTimeout(() => {
    if (!recorded) {
      recorded = true;
      // The process ends below whether or not the log could be written.
      Result.try(() => {
        append({
          kind: "end-notice",
          id: input.id,
          at: now(),
          notice: {
            status: "deadline",
            exit: 4,
            receipt: `notice deadline exceeded after ${input.deadlineMs} ms`,
          },
        });
      });
    }
    process.exit(4);
  }, input.deadlineMs + hardExitSlackMs);
  await waitForParentExit(input.parentPid);
  const notice = await sendEndNotice(input, env, deadlineAt);
  if (!recorded) {
    recorded = true;
    append({ kind: "end-notice", id: input.id, at: now(), notice });
  }
  await flushRunPublications();
  clearTimeout(hard);
  return notice;
}

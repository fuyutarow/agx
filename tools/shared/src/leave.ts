/**
 * End the process once its output has been delivered. `process.exit` alone cuts a pipe at 64 KB, and so does waiting for
 * the callback of an empty write or for "drain"; ending the stream does not (measured on Bun 1.5.0, 1 MB on each stream).
 * Where nothing else holds the event loop, setting `process.exitCode` is enough.
 */
const delivered = async (stream: NodeJS.WriteStream): Promise<void> =>
  new Promise((done) => {
    // A reader that has gone away wants no more.
    stream.once("error", () => {
      done();
    });
    stream.end(() => {
      done();
    });
  });

export async function leave(code: number): Promise<never> {
  await Promise.all([delivered(process.stdout), delivered(process.stderr)]);
  // eslint-disable-next-line unicorn/no-process-exit -- work that nobody waits for may still hold the event loop.
  return process.exit(code);
}

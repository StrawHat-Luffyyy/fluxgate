import type { Readable } from "node:stream";

interface RelayOptions {
  /** How long to wait for a client that has stopped reading. */
  stallTimeoutMs: number;
  /** Runs once, whether the body was passed on, failed, or the client went away. */
  onDone: (bytes: number) => void;
}

/**
 * Hands an upstream's body to the client as it comes in, no faster than the client takes it.
 */
export const relayBody = (
  body: Readable,
  { stallTimeoutMs, onDone }: RelayOptions,
): ReadableStream<Uint8Array> => {
  let bytes = 0;
  let done = false;
  let stallTimer: NodeJS.Timeout | undefined;

  const finish = () => {
    clearTimeout(stallTimer);
    if (done) return false;
    done = true;
    onDone(bytes);
    return true;
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      body.on("data", (chunk: Buffer) => {
        if (done) return;
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
        if (controller.desiredSize! > 0) return;
        body.pause();
        // undici's own timeout does not run while the body is paused.
        stallTimer = setTimeout(() => {
          if (!finish()) return;
          controller.error(new Error("The client stopped reading"));
          body.destroy();
        }, stallTimeoutMs);
      });
      body.on("end", () => {
        if (finish()) controller.close();
      });
      body.on("error", (err) => {
        if (finish()) controller.error(err);
      });
    },
    pull() {
      clearTimeout(stallTimer);
      body.resume();
    },
    cancel() {
      finish();
      body.destroy();
    },
  });
};

import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { relayBody } from "../../src/proxy/relayBody.js";

const relay = (stallTimeoutMs = 60_000) => {
  const body = new Readable({ read() {} });
  const onDone = vi.fn();
  const reader = relayBody(body, { stallTimeoutMs, onDone }).getReader();
  return { body, onDone, reader };
};

describe("relayBody", () => {
  it("passes chunks on, and reports once how much it was", async () => {
    const { body, onDone, reader } = relay();
    body.push("abc");
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("abc");
    body.push("de");
    body.push(null);
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("de");
    expect((await reader.read()).done).toBe(true);
    expect(onDone.mock.calls).toEqual([[5]]);
  });

  it("stops the upstream when the reader does, and reports what was passed on", async () => {
    const { body, onDone, reader } = relay();
    body.on("error", () => {});
    body.push("abc");
    await reader.read();
    await reader.cancel();
    expect(body.destroyed).toBe(true);
    expect(onDone.mock.calls).toEqual([[3]]);
  });

  it("fails the reader when the upstream does", async () => {
    const { body, onDone, reader } = relay();
    const read = reader.read();
    body.destroy(new Error("other side closed"));
    await expect(read).rejects.toThrow("other side closed");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("gives up on a reader that has stopped, and not on an upstream that is slow", async () => {
    const { body, onDone, reader } = relay(50);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(onDone).not.toHaveBeenCalled();
    body.push("abc");
    await reader.read();
    body.push("abc");
    body.push("abc");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(body.destroyed).toBe(true);
    await expect(reader.read()).rejects.toThrow("stopped reading");
  });
});

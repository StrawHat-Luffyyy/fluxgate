import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.MAX_CONCURRENT_REQUESTS_PER_TENANT = "2";
});

import { takeSlot } from "../../src/proxy/concurrency.js";

describe("takeSlot", () => {
  it("gives each tenant its own slots, and none beyond the limit", () => {
    expect(takeSlot("a")).toBeDefined();
    expect(takeSlot("a")).toBeDefined();
    expect(takeSlot("a")).toBeUndefined();
    expect(takeSlot("b")).toBeDefined();
  });

  it("frees one slot, however often it is given back", () => {
    const release = takeSlot("c")!;
    takeSlot("c");
    release();
    release();
    expect(takeSlot("c")).toBeDefined();
    expect(takeSlot("c")).toBeUndefined();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidationChannel } from "../../src/config/env.js";
import { redis } from "../../src/redis/client.js";
import { clearLookupCaches, lookupCache, onInvalidation } from "../../src/redis/lookupCache.js";
import { waitForRedis } from "./helpers.js";

/** A second copy of the modules has its own memory and connection, like another gateway. */
const otherInstance = async () => {
  vi.resetModules();
  const client = await import("../../src/redis/client.js");
  const cache = await import("../../src/redis/lookupCache.js");
  const listener = await import("../../src/redis/invalidationListener.js");
  await vi.waitFor(() => expect(client.redis.status).toBe("ready"));
  return { ...cache, ...listener, redis: client.redis };
};

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

let names = 0;
const options = { keepSeconds: 60, maxStaleMs: 60_000 };

describe("lookupCache", () => {
  /** Stands in for the table that the caches read. */
  let rows: Map<string, string>;
  let load: ReturnType<typeof vi.fn<(id: string) => Promise<string | null>>>;
  let name: string;

  beforeEach(async () => {
    await waitForRedis();
    await redis.flushdb();
    clearLookupCaches();
    rows = new Map([["a", "old"]]);
    load = vi.fn(async (id: string) => rows.get(id) ?? null);
    name = `test${(names += 1)}`;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("when a row changes during a lookup", () => {
    /** A lookup that has read the old row, and is held up before it can do anything with it. */
    const lookupHeldUp = () => {
      const read = gate();
      const finish = gate();
      load.mockImplementationOnce(async (id) => {
        const value = rows.get(id) ?? null;
        read.open();
        await finish.opened;
        return value;
      });
      return { read: read.opened, finish: finish.open };
    };

    it("does not keep what the lookup had read, here or in Redis", async () => {
      const cache = lookupCache({ name, load, ...options });
      const lookup = lookupHeldUp();
      const early = cache.get("a");
      await lookup.read;

      rows.delete("a");
      await cache.invalidate("a");
      lookup.finish();

      expect(await early).toBe("old"); // It was asked before the change.
      expect(await cache.get("a")).toBeNull();
      clearLookupCaches();
      expect(await cache.get("a")).toBeNull();
    });

    it("does not let a caller join the lookup after the change", async () => {
      const cache = lookupCache({ name, load, ...options });
      const lookup = lookupHeldUp();
      const early = cache.get("a");
      await lookup.read;

      rows.set("a", "new");
      await cache.invalidate("a");
      expect(await cache.get("a")).toBe("new");
      lookup.finish();
      await early;
      expect(await cache.get("a")).toBe("new");
    });

    it("does not let another instance's lookup put the old row back into Redis", async () => {
      const cache = lookupCache({ name, load, ...options });
      const other = await otherInstance();
      const otherCache = other.lookupCache({ name, load, ...options });
      const lookup = lookupHeldUp();
      const early = otherCache.get("a");
      await lookup.read;

      rows.set("a", "new");
      await cache.invalidate("a");
      lookup.finish();
      await early;
      clearLookupCaches();
      expect(await cache.get("a")).toBe("new");
      other.redis.disconnect();
    });

    it("does not keep an entry that was read from Redis just before the change", async () => {
      const cache = lookupCache({ name, load, ...options });
      await cache.get("a");
      clearLookupCaches();

      const read = gate();
      const finish = gate();
      const get = redis.get.bind(redis);
      vi.spyOn(redis, "get").mockImplementationOnce(async (key) => {
        const raw = await get(key);
        read.open();
        await finish.opened;
        return raw;
      });
      const early = cache.get("a");
      await read.opened;
      rows.set("a", "new");
      await cache.invalidate("a");
      finish.open();
      await early;
      expect(await cache.get("a")).toBe("new");
    });

    it("does not store an answer that took longer than the marker is kept", async () => {
      const cache = lookupCache({ name, load, ...options });
      vi.useFakeTimers({ toFake: ["Date"] });
      load.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 11_000);
        return "old";
      });
      await cache.get("a");
      expect(await redis.keys(`fluxgate:cache:${name}:*`)).toEqual([]);
    });
  });

  describe("between two instances", () => {
    it("applies a change on the other one at once", async () => {
      const cache = lookupCache({ name, load, ...options });
      const other = await otherInstance();
      const otherCache = other.lookupCache({ name, load, ...options });
      other.startInvalidationListener();
      await vi.waitFor(async () =>
        expect((await redis.pubsub("NUMSUB", invalidationChannel))[1]).toBeGreaterThan(0),
      );
      expect(await otherCache.get("a")).toBe("old");

      rows.set("a", "new");
      await cache.invalidate("a");
      // Far less than the 4 s after which it would have looked by itself.
      await vi.waitFor(async () => expect(await otherCache.get("a")).toBe("new"), { timeout: 1_000 });
      other.stopInvalidationListener();
      other.redis.disconnect();
    });

    it.each(["the message", "the message and the change in Redis"])(
      "applies it within 5 seconds when %s gets lost",
      async (lost) => {
        const cache = lookupCache({ name, load, ...options });
        const other = await otherInstance(); // It does not listen.
        const otherCache = other.lookupCache({ name, load, ...options });
        await cache.get("a");
        // Read from Redis, so already some time old when this instance first sees it.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(await otherCache.get("a")).toBe("old");

        rows.set("a", "new");
        const changedAt = Date.now();
        if (lost === "the message") await cache.invalidate("a");
        while ((await otherCache.get("a")) === "old") {
          expect(Date.now() - changedAt).toBeLessThan(5_000);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(Date.now() - changedAt).toBeLessThan(5_000);
        other.redis.disconnect();
      },
    );

    it("counts the 5 seconds from the lookup in Postgres, not from the copy taken of it", async () => {
      const cache = lookupCache({ name, load, ...options });
      const other = await otherInstance();
      const otherCache = other.lookupCache({ name, load, ...options });
      vi.useFakeTimers({ toFake: ["Date"] });
      await cache.get("a");
      rows.set("a", "new"); // Without anyone being told.
      vi.setSystemTime(Date.now() + 3_900);
      expect(await otherCache.get("a")).toBe("old");
      vi.setSystemTime(Date.now() + 1_000);
      expect(await otherCache.get("a")).toBe("new");
      other.redis.disconnect();
    });

    it("does not trust an entry from a clock that is far ahead", async () => {
      const cache = lookupCache({ name, load, ...options });
      const entry = { value: "planted", checkedAt: Date.now() + 3_600_000 };
      await redis.set(`fluxgate:cache:${name}:a`, JSON.stringify(entry));
      expect(await cache.get("a")).toBe("old");
      expect(await cache.get("a")).toBe("old");
    });
  });

  describe("messages from the shared channel", () => {
    it("can make it look something up again, and nothing else", async () => {
      const cache = lookupCache({ name, load, ...options });
      const id = `fluxgate:cache:${name}:a`;
      await cache.get("a");
      expect(load).toHaveBeenCalledTimes(1);
      const get = vi.spyOn(redis, "get");

      const ignored = ["", "a", "{}", `other:${id}`, `${id}\n`, `${id}${"x".repeat(1_000)}`];
      ignored.forEach(onInvalidation);
      expect(await cache.get("a")).toBe("old");
      expect(get).not.toHaveBeenCalled();

      onInvalidation(id);
      expect(await cache.get("a")).toBe("old");
      expect(get).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(1); // Redis still had it.
    });
  });

  describe("size", () => {
    const fill = async (count: number, get: (id: string) => Promise<unknown>) => {
      for (let i = 0; i < count; i += 1_000) {
        await Promise.all(Array.from({ length: 1_000 }, (_, n) => get(`n${i + n}`)));
      }
    };

    it("keeps the newest 10,000 entries in the process", async () => {
      load.mockImplementation(async (id) => `value of ${id}`);
      const cache = lookupCache({ name, load, ...options });
      vi.useFakeTimers({ toFake: ["Date"] }); // Filling it can take longer than entries are trusted.
      await fill(11_000, cache.get);
      const get = vi.spyOn(redis, "get");
      await cache.get("n10999");
      await cache.get("n1000");
      expect(get).not.toHaveBeenCalled();
      await cache.get("n999");
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("does not let lookups of things that do not exist push out real entries", async () => {
      const cache = lookupCache({ name, load, ...options, missingForMs: 30_000 });
      vi.useFakeTimers({ toFake: ["Date"] });
      await cache.get("a");
      await fill(11_000, cache.get);
      const get = vi.spyOn(redis, "get");
      await cache.get("a");
      expect(get).not.toHaveBeenCalled();
      // And those are limited too.
      await cache.get("n999");
      expect(get).toHaveBeenCalledTimes(1);
    });
  });

  describe("when Postgres does not answer", () => {
    const jumpAhead = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });

    it("uses an earlier answer until it is too old", async () => {
      const cache = lookupCache({ name, load, ...options });
      await cache.get("a");
      load.mockRejectedValue(new Error("connection refused"));
      jumpAhead(30_000);
      expect(await cache.get("a")).toBe("old");
      vi.setSystemTime(Date.now() + 31_000);
      await expect(cache.get("a")).rejects.toThrow("connection refused");
    });

    it("does not wait long for it, and not on every request", async () => {
      const cache = lookupCache({ name, load, ...options });
      await cache.get("a");
      load.mockImplementation(() => new Promise(() => {}));
      jumpAhead(5_000);
      const started = performance.now();
      expect(await cache.get("a")).toBe("old");
      const first = performance.now() - started;
      expect(first).toBeGreaterThan(400);
      expect(first).toBeLessThan(1_000);
      const again = performance.now();
      expect(await cache.get("a")).toBe("old");
      expect(performance.now() - again).toBeLessThan(100);
    });

    it("does not use an answer from before a change", async () => {
      const cache = lookupCache({ name, load, ...options });
      await cache.get("a");
      load.mockRejectedValue(new Error("connection refused"));
      await cache.invalidate("a");
      await expect(cache.get("a")).rejects.toThrow("connection refused");
    });

    it("gives up after 5 seconds when there is no earlier answer", async () => {
      const cache = lookupCache({ name, load, ...options });
      load.mockImplementation(() => new Promise(() => {}));
      const started = performance.now();
      await expect(cache.get("a")).rejects.toThrow("did not answer in time");
      expect(performance.now() - started).toBeLessThan(6_000);
    });
  });

  it("asks Postgres once for a burst of requests", async () => {
    const cache = lookupCache({ name, load, ...options });
    const values = await Promise.all(Array.from({ length: 200 }, () => cache.get("a")));
    expect(new Set(values)).toEqual(new Set(["old"]));
    expect(load).toHaveBeenCalledTimes(1);
  });
});

import net from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Before anything reads the environment: this file's Redis can be made to hang.
const { proxy, directUrl } = await vi.hoisted(async () => {
  const { startFreezableProxy } = await import("./freezableProxy.js");
  const directUrl = process.env.REDIS_URL!;
  const proxy = await startFreezableProxy(directUrl);
  process.env.REDIS_URL = proxy.url;
  return { proxy, directUrl };
});

import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { redisTimeouts } from "../../src/monitoring/metrics.js";
import { BreakerRedis, RedisUnavailableError } from "../../src/redis/breaker.js";
import { redis } from "../../src/redis/client.js";
import { clearLookupCaches } from "../../src/redis/lookupCache.js";
import {
  createApiKey,
  createTenant,
  resetState,
  startTestServer,
  type Session,
  type TestServer,
} from "./helpers.js";

const TIMEOUT_MS = 250;
const time = async (work: () => Promise<unknown>) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

afterAll(async () => {
  redis.disconnect();
  await proxy.close();
});

describe("the Redis client when Redis hangs", () => {
  let client: BreakerRedis;
  const ready = () =>
    vi.waitFor(() => expect(client.status).toBe("ready"), { timeout: 10_000, interval: 10 });

  beforeEach(async () => {
    proxy.thaw();
    client = new BreakerRedis(proxy.url, TIMEOUT_MS);
    client.on("error", () => {});
    await ready();
  });
  afterEach(() => {
    client.disconnect();
    proxy.thaw();
  });

  it("waits once, not once for every command", async () => {
    proxy.freeze();
    const elapsed = await time(async () => {
      for (let i = 0; i < 7; i++) {
        await expect(client.get("x")).rejects.toBeInstanceOf(RedisUnavailableError);
      }
    });
    expect(elapsed).toBeGreaterThan(TIMEOUT_MS - 20);
    expect(elapsed).toBeLessThan(TIMEOUT_MS + 50);
  });

  it("fails everything in flight together, however late it was sent", async () => {
    proxy.freeze();
    const first = client.get("x").catch((err) => err);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const late = await time(() => client.get("y").catch((err) => expect(err).toBeInstanceOf(RedisUnavailableError)));
    expect(late).toBeLessThan(120);
    expect(await first).toBeInstanceOf(RedisUnavailableError);
  });

  it("refuses pipelines, transactions and scripts at once as well", async () => {
    proxy.freeze();
    await client.get("x").catch(() => {});
    const elapsed = await time(async () => {
      const results = await client.pipeline().get("a").set("b", "1").exec();
      expect(results?.every(([err]) => err instanceof RedisUnavailableError)).toBe(true);
      await expect(client.multi().incr("a").pttl("a").exec()).rejects.toThrow();
      await expect(client.eval("return 1", 0)).rejects.toThrow();
    });
    expect(elapsed).toBeLessThan(50);
  });

  it("does not try the commands of requests on a Redis that still hangs", async () => {
    proxy.freeze();
    await client.get("x").catch(() => {});
    const connections = proxy.accepted();
    const slowest = { ms: 0 };
    // Long enough for several reconnects, all of which are accepted and then hang.
    const until = Date.now() + 3_000;
    while (Date.now() < until) {
      slowest.ms = Math.max(slowest.ms, await time(() => client.get("x").catch(() => {})));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(proxy.accepted()).toBeGreaterThan(connections);
    expect(slowest.ms).toBeLessThan(TIMEOUT_MS / 2);
  });

  it("works again by itself once Redis answers", async () => {
    proxy.freeze();
    await client.get("x").catch(() => {});
    proxy.thaw();
    await ready();
    expect(await client.ping()).toBe("PONG");
  });

  it("does not take a busy process for a Redis that hangs", async () => {
    // Not through the proxy, which runs in this process and would be just as busy.
    client.disconnect();
    client = new BreakerRedis(directUrl, TIMEOUT_MS);
    await ready();
    const trips = vi.fn();
    client.on("trip", trips);
    // From here, timers run before the connection is read again.
    await new Promise((resolve) => setImmediate(resolve));
    const answer = client.ping();
    const until = performance.now() + TIMEOUT_MS * 2;
    while (performance.now() < until); // The answer arrives, and nothing can read it.
    expect(await answer).toBe("PONG");
    expect(trips).not.toHaveBeenCalled();
  });

  describe("while a burst of other work keeps the process busy", () => {
    let server: net.Server;
    let sockets: net.Socket[];

    // More than one turn of the event loop takes in on Windows, so a reply waits behind them.
    beforeEach(async () => {
      server = net.createServer((socket) =>
        socket.on("data", () => {
          const until = performance.now() + 2.5;
          while (performance.now() < until);
        }),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as net.AddressInfo;
      const open = () =>
        new Promise<net.Socket>((resolve, reject) => {
          const socket = net.connect(port, "127.0.0.1", () => resolve(socket)).on("error", reject);
        });
      sockets = [];
      // In groups, because a server refuses connections while too many wait to be accepted.
      while (sockets.length < 400) sockets.push(...(await Promise.all(Array.from({ length: 25 }, open))));
    });
    afterEach(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    });
    const burst = () => sockets.forEach((socket) => socket.write("x"));

    it("does not take a reply that waits in line for one that never came", async () => {
      client.disconnect();
      client = new BreakerRedis(directUrl, TIMEOUT_MS);
      await ready();
      const trips = vi.fn();
      client.on("trip", trips);
      burst();
      const elapsed = await time(async () => expect(await client.ping()).toBe("PONG"));
      expect(trips).not.toHaveBeenCalled();
      console.log(`Redis answered behind a burst after ${elapsed.toFixed(0)} ms`);
    });

    it("still notices a Redis that hangs, soon after the burst", async () => {
      proxy.freeze();
      burst();
      const elapsed = await time(() => expect(client.ping()).rejects.toBeInstanceOf(RedisUnavailableError));
      // About a second of work, and then the timeout.
      expect(elapsed).toBeLessThan(5_000);
    });
  });

  it("backs off from a Redis that accepts connections and then hangs again", async () => {
    const attempts: number[] = [];
    client.on("reconnecting", (delay: number) => attempts.push(delay));
    for (let i = 0; i < 3; i++) {
      proxy.freeze();
      await client.get("x").catch(() => {});
      proxy.thaw();
      await ready();
    }
    expect(attempts).toEqual([1_000, 2_000, 4_000]);
  });
});

describe("the gateway when Redis hangs", () => {
  let tenant: Session;
  let apiKey: { id: string; rawKey: string };
  let upstream: TestServer;

  const call = (rawKey = apiKey.rawKey) =>
    app.request("/gateway/svc", { headers: { Authorization: `Bearer ${rawKey}` } });
  const served = async () => {
    const res = await call();
    expect(await res.text()).toBe("served");
    return res;
  };
  const trips = async () => (await redisTimeouts.get()).values[0].value;

  beforeEach(async () => {
    proxy.thaw();
    await vi.waitFor(() => expect(redis.status).toBe("ready"), { timeout: 20_000 });
    await resetState();
    tenant = await createTenant();
    apiKey = await createApiKey(tenant);
    upstream = await startTestServer((_, res) => res.end("served"));
    await tenant.request("POST", "/admin/routes", { pathPrefix: "/svc", targetUrl: upstream.url });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    proxy.thaw();
    await upstream.close();
  }, 20_000);

  it("adds under 300 ms to the first request and under 10 ms to the next ones", async () => {
    const usual: number[] = [];
    for (let i = 0; i < 40; i++) usual.push(await time(served));
    const before = await trips();

    proxy.freeze();
    // As on an instance that has just started: every lookup would go to Redis.
    clearLookupCaches();
    let res!: Response;
    const first = await time(async () => (res = await served()));
    expect(res.headers.get("x-ratelimit-fallback")).toBe("fail-open");
    expect(await trips()).toBe(before + 1);

    const later: number[] = [];
    for (let i = 0; i < 40; i++) later.push(await time(served));
    console.log(
      `Redis hung: usual ${median(usual).toFixed(1)} ms, first ${first.toFixed(1)} ms, ` +
        `then ${median(later).toFixed(1)} ms (slowest ${Math.max(...later).toFixed(1)} ms)`,
    );
    expect(first - median(usual)).toBeLessThan(300);
    expect(median(later) - median(usual)).toBeLessThan(10);
    expect(await trips()).toBe(before + 1);
  });

  it("still refuses unknown keys, and all keys once the database is gone too", async () => {
    await served();
    proxy.freeze();
    clearLookupCaches();
    expect((await call("fg_live_unknown")).status).toBe(401);

    await served(); // Remembered in this process now.
    vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("connection refused");
    });
    expect((await call()).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "AUTH_UNAVAILABLE" });
  });
});

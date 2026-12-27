import { createServer, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, startGateway, waitFor, type RunningProcess } from "./support.js";

// Things that only the server entry point does. Kafka is not needed.

const PORTS = [3122, 3123];
const urlOf = (port: number) => `http://127.0.0.1:${port}`;

describe("the running gateway process", () => {
  let upstream: Server;
  let upstreamUrl: string;
  let gateways: RunningProcess[] = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      if (req.url?.startsWith("/slow")) setTimeout(() => res.end("finished"), 1_500);
      else res.end("served");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await Promise.all(gateways.map((gateway) => gateway.stop()));
    gateways = [];
  });

  afterAll(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  const start = async (port: number, env: NodeJS.ProcessEnv = {}) => {
    const gateway = startGateway(port, { KAFKA_BROKER: "127.0.0.1:59092", ...env });
    gateways.push(gateway);
    await waitFor("gateway to listen", async () => (await fetch(`${urlOf(port)}/health/live`)).ok);
    return gateway;
  };

  const provision = async () => {
    const { api, apiKey } = await provisionTenant(urlOf(PORTS[0]));
    await api.request("POST", "/admin/routes", { pathPrefix: "/svc", targetUrl: upstreamUrl });
    const call = (port = PORTS[0], route = "/svc") =>
      fetch(`${urlOf(port)}/gateway${route}`, { headers: { Authorization: `Bearer ${apiKey}` } });
    return { api, apiKey, call };
  };

  it("serves traffic with a Redis that accepts connections and never answers", async () => {
    const sockets = new Set<Socket>();
    const stub = createTcpServer((socket) => {
      sockets.add(socket.resume().on("error", () => {}));
    });
    await new Promise<void>((resolve) => stub.listen(3124, "127.0.0.1", resolve));
    try {
      await start(PORTS[0], { REDIS_URL: "redis://127.0.0.1:3124" });
      const { call } = await provision();
      const took: number[] = [];
      for (let i = 0; i < 30; i++) {
        const started = performance.now();
        const res = await call();
        expect(await res.text()).toBe("served");
        expect(res.headers.get("x-ratelimit-fallback")).toBe("fail-open");
        took.push(performance.now() - started);
      }
      expect(sockets.size).toBeGreaterThan(0);
      expect(Math.max(...took)).toBeLessThan(300);
      console.log(`Redis stub: first ${took[0].toFixed(1)} ms, median ${took.sort((a, b) => a - b)[15].toFixed(1)} ms`);
    } finally {
      await gateways.pop()?.stop();
      for (const socket of sockets) socket.destroy();
      stub.close();
    }
  });

  it("stops accepting a revoked key on another process at once", async () => {
    await Promise.all(PORTS.map((port) => start(port)));
    const { api, call } = await provision();
    // Also gives the second process time to subscribe.
    await waitFor("the key to work on both", async () => (await call(PORTS[1])).ok && (await call()).ok);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect((await call(PORTS[1])).status).toBe(200);

    const { keys } = (await (await api.request("GET", "/keys")).json()) as { keys: { id: string }[] };
    await api.request("DELETE", `/keys/${keys[0].id}`);
    const revokedAt = Date.now();
    expect((await call()).status).toBe(401);
    await waitFor("the other process to refuse it", async () => (await call(PORTS[1])).status === 401);
    // By itself it would have taken up to 4 seconds.
    expect(Date.now() - revokedAt).toBeLessThan(1_000);
  });

  it.each([
    { command: "reject", logged: "unexpected rejection" },
    { command: "throw", logged: "unexpected exception" },
  ])("after an unexpected error ($command), finishes what it is doing and exits with 1", async ({ command, logged }) => {
    const preload = pathToFileURL(path.resolve("tests/e2e/failing.mjs")).href;
    const gateway = await start(PORTS[0], { NODE_OPTIONS: `--import ${preload}` });
    const { apiKey, call } = await provision();

    // A connection that is kept open must not hold up the exit once its response is done.
    const kept = connect(PORTS[0], "127.0.0.1");
    let received = "";
    kept.on("data", (chunk) => (received += chunk));
    kept.on("error", () => {});
    kept.write(`GET /gateway/svc/slow HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${apiKey}\r\n\r\n`);
    const inFlight = call(PORTS[0], "/svc/slow");
    await new Promise((resolve) => setTimeout(resolve, 500));

    const failedAt = Date.now();
    const exited = new Promise<number | null>((resolve) => gateway.child.on("exit", resolve));
    gateway.child.stdin!.write(command);

    const res = await inFlight;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("finished");
    expect(await exited).toBe(1);
    expect(Date.now() - failedAt).toBeLessThan(8_000); // Not the 15 s limit on draining.
    expect(received).toContain("finished");
    expect(gateway.output()).toContain(logged);
    expect(gateway.output()).toContain("Shutdown complete");
  });

  it("keeps idle connections longer than a load balancer does", async () => {
    await start(PORTS[0]);
    const res = await fetch(`${urlOf(PORTS[0])}/health/live`);
    expect(res.headers.get("keep-alive")).toBe("timeout=65");
  });
});

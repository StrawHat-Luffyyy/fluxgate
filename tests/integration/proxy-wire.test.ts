import { randomBytes } from "node:crypto";
import { request as httpRequest, type ServerResponse } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.MAX_CONCURRENT_REQUESTS_PER_TENANT = "3";
  process.env.CLIENT_STALL_TIMEOUT_MS = "500";
});

import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { requestLogs } from "../../src/db/schema.js";
import {
  concurrencyRejections,
  gatewayOverheadHistogram,
  upstreamInFlight,
  upstreamLatencyHistogram,
} from "../../src/monitoring/metrics.js";
import { flushRequestLogs } from "../../src/telemetry/requestLogWriter.js";
import {
  createApiKey,
  createTenant,
  resetState,
  startTestServer,
  type Session,
  type TestServer,
} from "./helpers.js";

const MB = 1024 * 1024;
const LIMIT = 3;

// Over real sockets, because app.request() has neither connections nor a client that can
// stop reading.
describe("the proxy on the wire", () => {
  let gateway: ServerType;
  let port: number;
  let tenant: Session;
  let apiKey: string;
  let upstream: TestServer;
  let answer: (req: { method: string; url: string }, res: ServerResponse) => void;
  let raw: { server: Server; url: string; reply: string | ((socket: Socket) => void) };

  beforeAll(async () => {
    port = await new Promise((resolve) => {
      gateway = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
    });
  });
  afterAll(() => new Promise((resolve) => gateway.close(resolve)));

  beforeEach(async () => {
    await resetState();
    tenant = await createTenant();
    apiKey = (await createApiKey(tenant)).rawKey;
    upstream = await startTestServer((req, res) => answer(req, res));

    // An upstream that can say things Node's own server would not.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", () => {
        if (typeof raw.reply === "string") socket.end(raw.reply);
        else raw.reply(socket);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    raw = { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, reply: "" };

    await addRoute(tenant, "/svc", upstream.url);
    await addRoute(tenant, "/raw", raw.url);
    await addRoute(tenant, "/down", "http://127.0.0.1:59999");
  });
  afterEach(async () => {
    raw.server.close();
    await upstream.close();
  });

  const addRoute = async (owner: Session, pathPrefix: string, targetUrl: string) => {
    const res = await owner.request("POST", "/admin/routes", { pathPrefix, targetUrl });
    expect(res.status).toBe(201);
  };
  const call = (path: string, init: RequestInit = {}, key = apiKey) =>
    fetch(`http://127.0.0.1:${port}/gateway${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, ...init.headers },
    });
  /** Sends bytes on one connection and collects what comes back until it closes or goes quiet. */
  const exchange = async (...requests: string[]) => {
    const socket = connect(port, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString("latin1")));
    const closed = new Promise((resolve) => socket.on("close", resolve));
    for (const request of requests) {
      const before = received.length;
      socket.write(request.replace("AUTH", `Host: x\r\nAuthorization: Bearer ${apiKey}`));
      await vi.waitFor(() => expect(received.length).toBeGreaterThan(before));
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 150))]);
    }
    socket.destroy();
    return received;
  };
  /** Reads a connection the way whatever is in front of the gateway would. */
  const responsesIn = (received: string) => {
    const responses: { status: number; body: string }[] = [];
    let rest = received;
    while (rest) {
      const [head] = rest.split("\r\n\r\n", 1);
      rest = rest.slice(head.length + 4);
      let body = "";
      const length = /^content-length: (\d+)/im.exec(head);
      const take = (count: number) => {
        body += rest.slice(0, count);
        rest = rest.slice(count);
      };
      if (length) take(Number(length[1]));
      else {
        for (let size = 1; size > 0; ) {
          const line = rest.slice(0, rest.indexOf("\r\n"));
          rest = rest.slice(line.length + 2);
          size = Number.parseInt(line, 16);
          take(size);
          rest = rest.slice(2);
        }
      }
      responses.push({ status: Number(head.slice(9, 12)), body });
    }
    return responses;
  };
  const inFlight = async () => (await upstreamInFlight.get()).values[0].value;

  describe("bodies and their length", () => {
    it.each([1_000, 3 * MB])("passes %i bytes on unchanged, and records how many", async (size) => {
      const body = randomBytes(size);
      answer = (_, res) => {
        res.setHeader("Content-Encoding", "br"); // Not decoded, so it does not have to be true.
        res.end(body);
      };
      const received = await new Promise<{ headers: unknown; body: Buffer }>((resolve, reject) => {
        // Not fetch, which would decode it.
        httpRequest(
          { port, host: "127.0.0.1", path: "/gateway/svc", headers: { Authorization: `Bearer ${apiKey}` } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
          },
        )
          .on("error", reject)
          .end();
      });
      expect(received.body.equals(body)).toBe(true);
      expect(received.headers).toMatchObject({ "content-encoding": "br", "content-length": String(size) });

      await vi.waitFor(async () => {
        await flushRequestLogs();
        const rows = await db.select().from(requestLogs).where(eq(requestLogs.tenantId, tenant.tenantId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ responseBytes: size, upstreamCalled: true, statusCode: 200 });
      });
    });

    it("streams a body of unknown length as it comes in", async () => {
      let finish!: () => void;
      answer = (_, res) => {
        res.write("first");
        finish = () => res.end("last");
      };
      const res = await call("/svc");
      const reader = res.body!.getReader();
      expect(Buffer.from((await reader.read()).value!).toString()).toBe("first");
      finish();
      expect(Buffer.from((await reader.read()).value!).toString()).toBe("last");
    });

    it.each([
      ["more than its length", "Content-Length: 2\r\n\r\nokHTTP/1.1 200 OK\r\nX-Planted: 1\r\n\r\n"],
      [
        "a length besides chunks",
        "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n1a\r\nHTTP/1.1 200 OK\r\nX-Planted\r\n0\r\n\r\n",
      ],
      [
        "a length besides chunks, which it tries to hide",
        "Connection: Transfer-Encoding\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n1a\r\nHTTP/1.1 200 OK\r\nX-Planted\r\n0\r\n\r\n",
      ],
    ])("an upstream that sends %s cannot answer the next request", async (_, rest) => {
      raw.reply = `HTTP/1.1 200 OK\r\n${rest}`;
      answer = (_, res) => res.end("genuine");
      const received = await exchange(
        "GET /gateway/raw HTTP/1.1\r\nAUTH\r\n\r\n",
        "GET /gateway/svc HTTP/1.1\r\nAUTH\r\n\r\n",
      );
      const [first, second, ...more] = responsesIn(received);
      expect(["ok", expect.stringContaining("Bad Gateway")]).toContainEqual(first.body);
      expect(second).toEqual({ status: 200, body: "genuine" });
      expect(more).toEqual([]);
    });

    it("answers 502 when a small body ends early", async () => {
      raw.reply = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nincomplete";
      expect((await call("/raw")).status).toBe(502);
    });

    it("breaks off the response when a large body does, so that it cannot pass for complete", async () => {
      raw.reply = `HTTP/1.1 200 OK\r\nContent-Length: ${MB}\r\n\r\nincomplete`;
      const res = await call("/raw");
      expect(res.status).toBe(200);
      await expect(res.arrayBuffer()).rejects.toThrow();
    });

    it.each([
      ["HEAD", 200, "Content-Length: 5\r\n\r\n"],
      ["GET", 204, "Content-Length: 5\r\n\r\n"],
      ["GET", 304, "Content-Length: 5\r\n\r\n"],
      ["GET", 205, "Content-Length: 5\r\n\r\nhello"],
    ])("sends no body with %s %i, and can use the connection again", async (method, status, rest) => {
      raw.reply = `HTTP/1.1 ${status} X\r\n${rest}`;
      answer = (_, res) => res.end("genuine");
      const received = await exchange(
        `${method} /gateway/raw HTTP/1.1\r\nAUTH\r\n\r\n`,
        "GET /gateway/svc HTTP/1.1\r\nAUTH\r\n\r\n",
      );
      expect(received).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
      expect(received).not.toContain("hello");
      expect(received).toContain("genuine");
      // A client may wait for this many bytes after a 205, and take them from what comes next.
      if (status === 204 || status === 205) expect(received).not.toMatch(/content-length: 5/i);
    });

    it("keeps repeated headers and unusual characters", async () => {
      raw.reply = Buffer.from(
        "HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nVary: x\r\nVary: y\r\nX-Name: caf\xe9\r\nContent-Length: 2\r\n\r\nok",
        "latin1",
      ) as unknown as string;
      const reply = raw.reply;
      raw.reply = (socket) => socket.end(reply);
      const res = await call("/raw");
      expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      expect(res.headers.get("vary")).toBe("x, y");
      expect(res.headers.get("x-name")).toBe("caf\xe9");
    });
  });

  describe("requests", () => {
    it("does not announce the body of a GET that it does not pass on", async () => {
      answer = (_, res) => res.end("ok");
      const received = await exchange("GET /gateway/svc HTTP/1.1\r\nAUTH\r\nContent-Length: 5\r\n\r\nhello");
      expect(received).toMatch(/^HTTP\/1\.1 200/);
      expect(upstream.requests[0].headers["content-length"]).toBeUndefined();
      expect(upstream.requests[0].headers["transfer-encoding"]).toBeUndefined();
    });

    it("passes on a large upload and records its size", async () => {
      answer = (_, res) => res.end("ok");
      const body = "x".repeat(2 * MB);
      expect((await call("/svc", { method: "PUT", body })).status).toBe(200);
      expect(upstream.requests[0].body).toBe(body);
      expect(upstream.requests[0].headers["content-length"]).toBe(String(2 * MB));
      await vi.waitFor(async () => {
        await flushRequestLogs();
        const [row] = await db.select().from(requestLogs).where(eq(requestLogs.tenantId, tenant.tenantId));
        expect(row.requestBytes).toBe(2 * MB);
      });
    });

    it("does not add headers of its own that change what an upstream answers", async () => {
      answer = (_, res) => res.end("ok");
      await exchange("GET /gateway/svc HTTP/1.1\r\nAUTH\r\n\r\n");
      for (const name of ["accept", "accept-encoding", "accept-language", "user-agent", "sec-fetch-mode"]) {
        expect(upstream.requests[0].headers[name]).toBeUndefined();
      }
    });

    it("refuses TRACE, whose answer would repeat the request's headers", async () => {
      const received = await exchange("TRACE /gateway/svc HTTP/1.1\r\nAUTH\r\n\r\n");
      expect(received).toMatch(/^HTTP\/1\.1 405/);
      expect(upstream.requests).toHaveLength(0);
    });
  });

  describe("the limit on concurrent requests", () => {
    /** Opens as many requests as the tenant may have, and leaves them waiting. */
    const occupy = async () => {
      const waiting: ServerResponse[] = [];
      answer = (_, res) => void waiting.push(res);
      const calls = Array.from({ length: LIMIT }, () => call("/svc"));
      await vi.waitFor(() => expect(waiting).toHaveLength(LIMIT));
      return { calls, finish: () => waiting.forEach((res) => res.end("done")) };
    };

    it("refuses the next one, leaves other tenants alone, and allows it once one has finished", async () => {
      const other = await createTenant("Other");
      const otherKey = (await createApiKey(other)).rawKey;
      const quick = await startTestServer((_, res) => res.end("quick"));
      await addRoute(other, "/svc", quick.url);
      await addRoute(tenant, "/quick", quick.url);
      const before = (await concurrencyRejections.get()).values[0].value;

      const { calls, finish } = await occupy();
      const refused = await call("/quick");
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(await refused.json()).toMatchObject({ error: "CONCURRENCY_LIMIT" });
      expect(quick.requests).toHaveLength(0);
      expect((await concurrencyRejections.get()).values[0].value).toBe(before + 1);
      expect((await call("/svc", {}, otherKey)).status).toBe(200);

      finish();
      for (const res of await Promise.all(calls)) expect(await res.text()).toBe("done");
      expect((await call("/quick")).status).toBe(200);

      await flushRequestLogs();
      const rows = await db.select().from(requestLogs).where(eq(requestLogs.tenantId, tenant.tenantId));
      expect(rows.filter((row) => row.statusCode === 429)).toMatchObject([
        { rateLimited: true, upstreamCalled: false },
      ]);
      await quick.close();
    });

    const abortWhen = async (path: string, started: () => Promise<unknown>) => {
      const abort = new AbortController();
      const pending = call(path, { signal: abort.signal }).then((res) => res.arrayBuffer());
      pending.catch(() => {});
      await started();
      abort.abort();
      await expect(pending).rejects.toThrow();
    };
    const calledUpstream = (count: number) => () => vi.waitFor(() => expect(upstream.requests).toHaveLength(count));
    const forEver = (res: ServerResponse) => {
      const write = () => {
        while (!res.destroyed && res.write(Buffer.alloc(64 * 1024)));
        if (!res.destroyed) res.once("drain", write);
      };
      write();
    };

    // One more than the limit each time, so that a slot which is not given back shows twice.
    it.each<[string, (attempt: number) => Promise<unknown>]>([
      ["a small response", async () => {
        answer = (_, res) => res.end("ok");
        expect(await (await call("/svc")).text()).toBe("ok");
      }],
      ["a streamed response", async () => {
        answer = (_, res) => res.end(Buffer.alloc(MB));
        expect((await (await call("/svc")).arrayBuffer()).byteLength).toBe(MB);
      }],
      ["a response without a body", async () => {
        answer = (_, res) => res.writeHead(204).end();
        expect((await call("/svc")).status).toBe(204);
        expect((await call("/svc", { method: "HEAD" })).status).toBe(204);
      }],
      ["an upstream that cannot be reached", async () => {
        expect((await call("/down")).status).toBe(502);
      }],
      ["an upstream that hangs up in the middle", async () => {
        raw.reply = `HTTP/1.1 200 OK\r\nContent-Length: ${MB}\r\n\r\nincomplete`;
        await expect((await call("/raw")).arrayBuffer()).rejects.toThrow();
      }],
      ["an upstream that hangs up in the middle of a small body", async () => {
        raw.reply = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nincomplete";
        expect((await call("/raw")).status).toBe(502);
      }],
      ["an upstream that does not answer in time", async () => {
        answer = () => {};
        expect((await call("/svc")).status).toBe(504);
      }],
      ["an upstream that stops in the middle", async () => {
        answer = (_, res) => void res.write("first");
        await expect((await call("/svc")).arrayBuffer()).rejects.toThrow();
      }],
      ["a client that leaves before the answer", async (attempt) => {
        answer = () => {};
        await abortWhen("/svc", calledUpstream(attempt));
      }],
      ["a client that leaves in the middle", async (attempt) => {
        answer = (_, res) => forEver(res);
        await abortWhen("/svc", calledUpstream(attempt));
      }],
      ["a client that leaves in the middle of an upload", async () => {
        answer = (_, res) => res.end("ok");
        const socket = connect(port, "127.0.0.1");
        socket.write(`POST /gateway/svc HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${apiKey}\r\nContent-Length: 100\r\n\r\nsome`);
        await vi.waitFor(async () => expect(await inFlight()).toBe(1));
        socket.destroy();
      }],
    ])("gives the slot back after %s", async (_, attempt) => {
      for (let i = 1; i <= LIMIT + 1; i++) {
        await attempt(i);
        await vi.waitFor(async () => expect(await inFlight()).toBe(0));
      }
      answer = (_, res) => res.end("ok");
      expect((await call("/svc")).status).toBe(200);
    });

    it("gives the slot back when a client stops reading, and hangs up on it and the upstream", async () => {
      let sent = 0;
      let hungUp = 0;
      answer = (_, res) => {
        const { socket } = res;
        res.on("close", () => {
          hungUp += 1;
          sent = Math.max(sent, socket!.bytesWritten);
        });
        forEver(res);
      };
      const sockets = Array.from({ length: LIMIT }, () => {
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        socket.pause();
        socket.write(`GET /gateway/svc HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${apiKey}\r\n\r\n`);
        return socket;
      });
      await vi.waitFor(async () => expect(await inFlight()).toBe(LIMIT));
      expect((await call("/svc")).status).toBe(429);

      await vi.waitFor(async () => expect(await inFlight()).toBe(0), { timeout: 5_000 });
      await vi.waitFor(() => expect(hungUp).toBe(LIMIT));
      expect(sent).toBeLessThan(20 * MB); // Held back, and not piled up in memory.
      // Without waiting for the clients to do anything.
      await vi.waitFor(async () => {
        const open = await new Promise((resolve) => gateway.getConnections((_, count) => resolve(count)));
        expect(open).toBeLessThan(LIMIT);
      });
      await Promise.all(
        sockets.map((socket) => {
          const closed = new Promise((resolve) => socket.on("close", resolve));
          socket.resume();
          return closed;
        }),
      );
      answer = (_, res) => res.end("ok");
      expect((await call("/svc")).status).toBe(200);
    });

    it("does not hang up on a client that reads slowly", async () => {
      answer = (_, res) => res.end(Buffer.alloc(8 * MB));
      const socket = connect(port, "127.0.0.1");
      socket.write(`GET /gateway/svc HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${apiKey}\r\nConnection: close\r\n\r\n`);
      let received = 0;
      socket.on("data", (chunk) => {
        received += chunk.length;
        socket.pause();
        setTimeout(() => socket.resume(), 10);
      });
      await new Promise((resolve) => socket.on("close", resolve));
      expect(received).toBeGreaterThan(8 * MB);
    });
  });

  describe("latency metrics", () => {
    const sums = async () => {
      const total = async (histogram: typeof upstreamLatencyHistogram | typeof gatewayOverheadHistogram) =>
        (await histogram.get()).values.filter(({ metricName }) => metricName?.endsWith("_sum"));
      const upstreamSums = await total(upstreamLatencyHistogram);
      return {
        upstream: (outcome: string) => upstreamSums.find(({ labels }) => labels.outcome === outcome)?.value ?? 0,
        overhead: (await total(gatewayOverheadHistogram))[0]?.value ?? 0,
      };
    };

    it("keeps the wait for the upstream apart from the gateway's own time", async () => {
      answer = (req, res) => {
        if (req.url === "/never") return;
        setTimeout(() => res.writeHead(req.url === "/bad" ? 500 : 200).end("ok"), 400);
      };
      const before = await sums();
      await (await call("/svc")).text();
      await (await call("/svc/bad")).text();
      await (await call("/svc/never")).text();
      await (await call("/down")).text();
      const after = await sums();
      expect(after.upstream("2xx") - before.upstream("2xx")).toBeGreaterThan(0.38);
      expect(after.upstream("5xx") - before.upstream("5xx")).toBeGreaterThan(0.38);
      expect(after.upstream("timeout") - before.upstream("timeout")).toBeGreaterThan(0.9);
      expect(after.upstream("error")).toBeGreaterThan(before.upstream("error"));
      expect(after.overhead - before.overhead).toBeLessThan(0.38);
    });
  });
});

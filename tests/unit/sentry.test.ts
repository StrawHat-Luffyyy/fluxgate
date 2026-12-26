import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import * as Sentry from "@sentry/node";
import { Hono } from "hono";
import { afterAll, expect, it, vi } from "vitest";

const received: string[] = [];
// Stands in for Sentry, so nothing leaves this machine.
const ingest = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    received.push(body);
    res.end("{}");
  });
});
let server: ServerType;

afterAll(async () => {
  await Sentry.close();
  vi.unstubAllEnvs();
  ingest.close();
  server.close();
});

it("sends errors without the credentials in the request", async () => {
  await new Promise<void>((resolve) => ingest.listen(0, "127.0.0.1", resolve));
  const { port } = ingest.address() as AddressInfo;
  vi.stubEnv("SENTRY_DSN", `http://public@127.0.0.1:${port}/1`);
  vi.resetModules();
  const { initSentry } = await import("../../src/monitoring/sentry.js");
  initSentry();

  const app = new Hono().post("/auth/link/accept", async (c) => {
    await c.req.json();
    Sentry.captureException(new Error("reported"));
    return c.text("ok");
  });
  const address = await new Promise<AddressInfo>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, resolve);
  });
  await fetch(`http://127.0.0.1:${address.port}/auth/link/accept`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer an-api-key",
      "X-Upstream-Authorization": "an-upstream-key",
      Cookie: "__Host-Fluxgate_session=a-session-cookie",
    },
    body: JSON.stringify({ token: "a-link-token" }),
  });
  await Sentry.flush(5_000);

  const sent = received.join("\n");
  expect(sent).toContain("reported");
  // Escaped, because Sentry quotes lines of this file from the stack trace.
  const leaked = sent.match(/a\x2dlink\x2dtoken|an\x2dapi\x2dkey|an\x2dupstream\x2dkey|a\x2dsession\x2dcookie/g);
  expect(leaked).toBeNull();
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Kafka, logLevel, type Producer } from "kafkajs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  freePort,
  provisionTenant,
  startConsumer,
  startGateway,
  waitFor,
  type RunningProcess,
} from "./support.js";

// Window detectors need an hour of traffic to compare with. It is written to Kafka with the
// timestamps it would have had, and everything from there on is real.

const MINUTE = 60_000;
const RUN_ID = crypto.randomUUID().slice(0, 8);
const GATEWAY_PORT = await freePort();
const BASE_URL = `http://127.0.0.1:${GATEWAY_PORT}`;

interface Webhook {
  type: string;
  data: { incidentId: string; signal: string; resolution: string | null; routePrefix: string };
}

describe("an error spike", () => {
  const kafka = new Kafka({
    brokers: [process.env.KAFKA_BROKER ?? "localhost:19092"],
    logLevel: logLevel.NOTHING,
  });
  let gateway: RunningProcess;
  let consumer: RunningProcess | undefined;
  let producer: Producer;
  let receiver: Server;
  let topic: string;
  let group: string;
  let start: number;
  let tenantId: string;
  let api: Awaited<ReturnType<typeof provisionTenant>>["api"];
  let webhooks: Webhook[];
  const topics: string[] = [];

  /** 60 requests in each of these minutes, counted from the start of the traffic. */
  const traffic = async (first: number, last: number, errorShare = 0) => {
    const messages = Array.from({ length: (last - first) * 60 }, (_, i) => {
      const timestamp = start + first * MINUTE + i * 1000;
      return {
        key: tenantId,
        timestamp: String(timestamp),
        value: JSON.stringify({
          requestId: crypto.randomUUID(),
          tenantId,
          apiKeyId: "k",
          method: "GET",
          path: "/orders",
          routePrefix: "/orders",
          clientIp: "",
          requestByteSize: 0,
          responseByteSize: 3000,
          statusCode: i % 10 < errorShare * 10 ? 503 : 200,
          latencyMs: 50 + (i % 7),
          rateLimited: false,
          upstreamCalled: true,
          timestamp,
        }),
      };
    });
    // The broker accepts 1 MB at a time.
    for (let i = 0; i < messages.length; i += 600) {
      await producer.send({ topic, messages: messages.slice(i, i + 600) });
    }
  };

  const runConsumer = async () => {
    const port = await freePort();
    consumer = startConsumer({
      KAFKA_TOPIC: topic,
      KAFKA_DLQ_TOPIC: `${topic}.dlq`,
      KAFKA_GROUP_ID: group,
      ALERT_ENDPOINT: `${BASE_URL}/internal/alerts`,
      HEALTH_PORT: String(port),
    });
  };
  const received = (type: string) =>
    waitFor(type, async () => webhooks.find((webhook) => webhook.type === type));

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        webhooks.push(JSON.parse(Buffer.concat(chunks).toString()) as Webhook);
        res.end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    producer = kafka.producer();
    await producer.connect();
    gateway = startGateway(GATEWAY_PORT, { KAFKA_TOPIC: `e2e.unused.${RUN_ID}` });
    await waitFor("gateway", async () => (await fetch(`${BASE_URL}/health/ready`)).ok);
  });

  beforeEach(async () => {
    webhooks = [];
    topic = `e2e.incidents.${RUN_ID}.${topics.length}`;
    group = `e2e-incidents-${RUN_ID}-${topics.length}`;
    topics.push(topic);
    // All of it in the past, or the consumer would leave it out as coming from a wrong clock.
    start = Math.floor(Date.now() / MINUTE) * MINUTE - 100 * MINUTE;
    ({ api } = await provisionTenant(BASE_URL));
    const me = (await (await api.request("GET", "/auth/me")).json()) as { user: { tenantId: string } };
    tenantId = me.user.tenantId;
    const { port } = receiver.address() as AddressInfo;
    await api.request("POST", "/webhooks", { url: `http://127.0.0.1:${port}/hook` });
  });

  afterAll(async () => {
    await consumer?.stop();
    await gateway?.stop();
    await producer?.disconnect();
    receiver?.closeAllConnections();
    receiver?.close();
    const admin = kafka.admin();
    await admin.connect();
    const existing = await admin.listTopics();
    await admin.deleteTopics({
      topics: existing.filter((name) => name.includes(RUN_ID)),
    });
    await admin.disconnect();
  });

  it("is one incident with one webhook for its start and one for its end, although the consumer is killed in between", async () => {
    await traffic(0, 60);
    await traffic(60, 66, 0.5);
    await runConsumer();
    await received("incident.opened");

    await consumer?.stop("SIGKILL");
    await traffic(66, 70, 0.5);
    await traffic(70, 90);
    await runConsumer();
    const resolved = await received("incident.resolved");
    await consumer?.stop();

    expect(resolved.data).toMatchObject({
      signal: "error_rate",
      routePrefix: "/orders",
      resolution: "recovered",
      startedAt: new Date(start + 60 * MINUTE).toISOString(),
      endedAt: new Date(start + 70 * MINUTE).toISOString(),
    });
    expect(webhooks.map((webhook) => webhook.type)).toEqual(["incident.opened", "incident.resolved"]);
    const list = await (await api.request("GET", "/incidents")).json();
    expect(list).toMatchObject({ activeCount: 0, incidents: [{ id: resolved.data.incidentId }] });
    expect((list as { incidents: unknown[] }).incidents).toHaveLength(1);
  });

  it("ends when traffic stops altogether", async () => {
    await traffic(0, 60);
    await traffic(60, 66, 0.5);
    await runConsumer();
    const resolved = await received("incident.resolved");
    expect(resolved.data.resolution).toBe("no_traffic");
    expect(webhooks.map((webhook) => webhook.type)).toEqual(["incident.opened", "incident.resolved"]);
  });
});

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { redis } from "../../src/redis/client.js";
import { clearLookupCaches } from "../../src/redis/lookupCache.js";

export const PASSWORD = "correct-horse-battery";

/** Empties all tables, the Redis test db and the caches in front of them. */
export const resetState = async () => {
  await waitForRedis();
  await db.execute(sql`truncate table tenants, request_logs, request_rollups, request_key_rollups cascade`);
  await redis.flushdb();
  clearLookupCaches();
};

export const waitForRedis = async () => {
  for (let i = 0; i < 50 && redis.status !== "ready"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

export interface Session {
  tenantId: string;
  userId: string;
  email: string;
  cookie: string;
  request: (method: string, path: string, body?: unknown) => Promise<Response>;
}

/** A request without a session, from an address of the test's choice. */
export const post = (path: string, body?: unknown, ip?: string) =>
  app.request(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    ip ? { incoming: { socket: { remoteAddress: ip } } } : undefined,
  );

const signedIn = (res: Response) => {
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const request = async (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { cookie, request };
};

/** Another session for an existing account, as from a second browser. */
export const signIn = async (email: string, password = PASSWORD) => {
  const login = await post("/auth/login", { email, password });
  if (login.status !== 200) throw new Error(`Login failed: ${login.status}`);
  return signedIn(login);
};

let counter = 0;

/** A new tenant with its admin, signed in through the real endpoints. */
export const createTenant = async (name = "Acme"): Promise<Session> => {
  counter += 1;
  const email = `admin-${counter}-${Date.now()}@example.com`;
  const signup = await app.request("/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenantName: name, email, password: PASSWORD }),
  });
  if (signup.status !== 201) throw new Error(`Signup failed: ${signup.status}`);
  const { user } = (await signup.json()) as { user: { id: string; tenantId: string } };
  const { cookie, request } = await signIn(email);
  return { tenantId: user.tenantId, userId: user.id, email, cookie, request };
};

export const invite = async (admin: Session, email: string, role = "viewer") => {
  const res = await admin.request("POST", "/team/invites", { email, role });
  if (res.status !== 201) throw new Error(`Invite failed: ${res.status}`);
  return (await res.json()) as { invite: { id: string }; token: string };
};

/** Invites someone to the admin's tenant and accepts as them, which signs them in. */
export const createMember = async (admin: Session, role: string): Promise<Session> => {
  counter += 1;
  const email = `${role}-${counter}-${Date.now()}@example.com`;
  const { token } = await invite(admin, email, role);
  const accepted = await post("/auth/link/accept", { token, password: PASSWORD });
  if (accepted.status !== 200) throw new Error(`Accepting failed: ${accepted.status}`);
  const { cookie, request } = signedIn(accepted);
  const { user } = (await (await request("GET", "/auth/me")).json()) as { user: { id: string } };
  return { tenantId: admin.tenantId, userId: user.id, email, cookie, request };
};

export const createViewer = (admin: Session) => createMember(admin, "viewer");

export const createApiKey = async (
  admin: Session,
  settings: Record<string, unknown> = {},
): Promise<{ id: string; rawKey: string }> => {
  const res = await admin.request("POST", "/keys", { name: "test", ...settings });
  if (res.status !== 201) throw new Error(`Create key failed: ${res.status}`);
  const body = (await res.json()) as { key: { id: string }; apiKey: string };
  return { id: body.key.id, rawKey: body.apiKey };
};

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface TestServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** A real HTTP server standing in for an upstream or a webhook receiver. */
export const startTestServer = async (
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<TestServer> => {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const recorded = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

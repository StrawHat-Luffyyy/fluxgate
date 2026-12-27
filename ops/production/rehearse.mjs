// Checks a rehearsal deployment from outside, through its TLS port. docs/Runbook.md has the
// steps before this one:
//   node --env-file=settings rehearse.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const { API_ORIGIN, DASHBOARD_ORIGIN, HTTP_PORT } = process.env;
const UPSTREAM = "http://203.0.113.10:4000"; // See compose.rehearsal.yaml.
const FORGED_IP = "198.51.100.7";
const FORGED_TRACE = "0123456789abcdef0123456789abcdef";

// Trusts only the deployment's own certificate authority, so a wrong certificate fails.
const agent = new https.Agent({ ca: readFileSync("ca.crt") });
let cookie = "";

const request = (url, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const { request } = url.startsWith("https:") ? https : http;
    const req = request(
      url,
      {
        method,
        agent: url.startsWith("https:") ? agent : undefined,
        // Not every system resolves .localhost names.
        lookup: (_host, options, done) =>
          options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4),
        headers: {
          ...(payload && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });

const api = async (method, path, body, expected = 200) => {
  const res = await request(`${API_ORIGIN}${path}`, { method, body, headers: { Cookie: cookie } });
  assert.equal(res.status, expected, `${method} ${path}: ${res.status} ${res.text}`);
  return res;
};

const eventually = async (what, probe, seconds = 60) => {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; ) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Waited ${seconds} seconds for ${what}`);
};

const step = async (name, run) => {
  const start = Date.now();
  await run();
  console.log(`ok  ${name} (${Date.now() - start} ms)`);
};

await step("plain HTTP redirects to HTTPS", async () => {
  const { host, hostname } = new URL(DASHBOARD_ORIGIN);
  const res = await request(`http://127.0.0.1:${HTTP_PORT}/login`, { headers: { Host: hostname } });
  assert.equal(res.status, 308);
  assert.equal(new URL(res.headers.location).host, host);
});

await step("the dashboard names this deployment's API, and may call it", async () => {
  const res = await request(`${DASHBOARD_ORIGIN}/login`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes(`data-api-url="${API_ORIGIN}"`), "no data-api-url in the page");
  assert.ok(res.headers["content-security-policy"].includes(`connect-src 'self' ${API_ORIGIN};`));
});

await step("metrics and internal endpoints are not public", async () => {
  for (const path of ["/metrics", "/METRICS", "/internal/alerts", "/internal"]) {
    assert.equal((await request(`${API_ORIGIN}${path}`)).status, 404, path);
  }
});

const id = randomBytes(4).toString("hex");
const account = { email: `rehearsal-${id}@example.com`, password: randomBytes(16).toString("hex") };
await step("sign up and sign in", async () => {
  await api("POST", "/auth/signup", { tenantName: `Rehearsal ${id}`, ...account }, 201);
  const res = await api("POST", "/auth/login", account);
  const [setCookie] = res.headers["set-cookie"];
  assert.match(setCookie, /^__Host-Fluxgate_session=.*HttpOnly.*Secure/);
  cookie = setCookie.split(";")[0];
});

let bearer;
await step("one proxied request", async () => {
  await api("POST", "/admin/routes", { pathPrefix: "/echo", targetUrl: UPSTREAM }, 201);
  bearer = `Bearer ${(await api("POST", "/keys", { name: "rehearsal" }, 201)).json().apiKey}`;
  const res = await request(`${API_ORIGIN}/gateway/echo/hello`, { headers: { Authorization: bearer } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json().url, "/hello");
  assert.ok(res.headers["x-ratelimit-remaining"], "the rate limiter is not working");
});

await step("the client's address is its own, and cannot be forged, nor can its trace", async () => {
  const res = await request(`${API_ORIGIN}/gateway/echo/`, {
    headers: {
      Authorization: bearer,
      "X-Forwarded-For": FORGED_IP,
      Traceparent: `00-${FORGED_TRACE}-0123456789abcdef-01`,
    },
  });
  // The gateway sends the upstream the address it believes in.
  const seen = res.json().headers["x-forwarded-for"];
  assert.ok(seen && !seen.includes(FORGED_IP), `the gateway believed ${seen}`);
  assert.notEqual(res.headers["x-trace-id"], FORGED_TRACE);

  // Without TRUST_PROXY it is the proxy's address, which all clients would then share.
  const proxy = execFileSync("docker", ["compose", "exec", "-T", "gateway", "getent", "hosts", "proxy"]);
  // endsWith, because an IPv4 address can arrive as ::ffff:172.18.0.2.
  assert.ok(!seen.endsWith(proxy.toString().split(/\s/)[0]), "every client looks like the proxy");
});

await step("one delivered webhook", async () => {
  const { endpoint } = (await api("POST", "/webhooks", { url: `${UPSTREAM}/hook` }, 201)).json();
  await api("POST", `/webhooks/${endpoint.id}/test`, undefined, 202);
  await eventually("the test webhook", async () =>
    (await api("GET", "/webhooks/deliveries")).json().deliveries.some((d) => d.status === "delivered"),
  );
});

await step("an incident is detected and its webhook delivered", async () => {
  // A route has to have had a few requests before one of them can be called unusual.
  for (let i = 0; i < 6; i++) {
    const res = await request(`${API_ORIGIN}/gateway/echo/`, { headers: { Authorization: bearer } });
    assert.equal(res.status, 200, res.text);
  }
  const res = await request(`${API_ORIGIN}/gateway/echo/upload`, {
    method: "POST",
    headers: { Authorization: bearer },
    body: Buffer.alloc(5_000_000, "x"),
  });
  assert.equal(res.json().receivedBytes, 5_000_000);
  await eventually("the incident webhook", async () =>
    (await api("GET", "/webhooks/deliveries"))
      .json()
      .deliveries.some((d) => d.eventType === "incident.opened" && d.status === "delivered"),
  );
});

// Last, because it uses up this address's failed attempts for a minute.
await step("a forged address does not get around throttling", async () => {
  const statuses = [];
  for (let i = 0; i < 105; i++) {
    const res = await request(`${API_ORIGIN}/gateway/echo/`, {
      headers: { Authorization: `Bearer guess-${id}-${i}`, "X-Forwarded-For": `198.51.100.${i}` },
    });
    statuses.push(res.status);
  }
  assert.equal(statuses[0], 401);
  assert.equal(statuses.at(-1), 429);
});

agent.destroy();
console.log("The deployment works.");

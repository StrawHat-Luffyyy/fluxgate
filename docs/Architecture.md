# Architecture

What runs, what each part owns, and what happens when a part fails. Reasons for the larger choices are in [`adr/`](adr/). The path of a single request is in [RequestLifecycle.md](RequestLifecycle.md).

## Processes

| Process | Code | Job |
| --- | --- | --- |
| Gateway | `src/` | Proxies tenant traffic, serves the dashboard API, receives alerts and delivers webhooks. One Node process using Hono |
| Dashboard | `frontend/` | Next.js app that calls the dashboard API from the browser. Holds no secrets and has no server-side data access |
| Consumer | `ai-service/` | Python process that reads traffic events from Kafka, scores them and posts alerts to the gateway |

They share data only through Kafka, the signed `/internal/alerts` endpoint and the HTTP API. The consumer has no access to Postgres or Redis.

## Stores

| Store | Holds | If it is down |
| --- | --- | --- |
| Postgres (Drizzle, `postgres.js`) | Tenants, users, sessions, invite and reset links, the audit log, hashed API keys, routes, rate limit settings, request logs and their hourly totals, incidents, anomalies, webhook endpoints and deliveries | Not ready (503). Keys used in the last minute and routes used in the last five keep working for that long; everything else fails closed |
| Redis (`ioredis`) | Rate limit state, a cache of keys, routes and limits that the instances share, messages about changes to them, the login and API key throttles, and the BullMQ queue | Ready but degraded. Requests pass without rate limiting, and the login and key throttles let attempts through. Webhooks wait in Postgres until the sweeper re-queues them |
| Kafka (Redpanda in compose) | Traffic events for the consumer, keyed by tenant, and a dead-letter topic | Ready but degraded. Events wait in a bounded buffer, then the oldest are dropped and counted |

Postgres has two connection pools: ten connections for the request path and two for analytics, so a heavy dashboard query cannot take the connections that authentication needs.

## Inside the gateway

- `app.ts` builds the application without binding a port, so tests call it directly. `server.ts` starts and stops everything.
- `routes/` validates input and calls `services/`, which own the database queries. Every query filters on the tenant from the session or API key, never on one from the request.
- `proxy/` forwards traffic and records it. `telemetry/` and `kafka/` hold the two buffers.
- `lib/ssrf.ts` is the only way to call a URL that a tenant supplied.
- `queue/` delivers webhooks, retries them and marks them dead.

## Telemetry

Each finished request goes to two independent bounded buffers. One is written in batches to `request_logs`, which every dashboard figure comes from. The other is published to Kafka for the consumer. Neither can slow a request, and either can fail without affecting the other. Records can be lost during a long outage, and a counter says how many, so this is not a basis for billing.

## Anomaly detection

The consumer compares each route's error rate, failed logins, latency and volume, minute by minute, with that route's own last hour. Single requests of an unusual size or latency are caught by a range guard, with an Isolation Forest in support. Alerts are grouped into incidents, at most one unresolved per tenant, route and signal, with one webhook at the start and one at the end ([ADR 0005](adr/0005-incidents-from-window-detectors.md)).

The consumer commits a Kafka offset only after handling what came before it, so a crash repeats work instead of losing it, and the gateway recognises repeats. After a restart it reads recent traffic again, without alerting, to rebuild what it compares with. All tuning and testing used synthetic data. The limits are in [`ai-service/README.md`](../ai-service/README.md).

## Security boundaries

| Caller | Proves itself with | Can reach |
| --- | --- | --- |
| API client | `Authorization: Bearer` key, stored as a SHA-256 hash | `/gateway/*` for its own tenant |
| Dashboard user | JWT in an HttpOnly, SameSite=strict cookie. The session, role and tenant are read from Postgres on each request, so ending a session or removing a person takes effect at once | The dashboard API for their own tenant, by role |
| Invited person, or one who lost their password | Random single-use token from an admin, stored as a SHA-256 hash. Invites last 7 days and reset links 24 hours | Setting their own password, once |
| Consumer | HMAC over the alert body, valid for five minutes | `/internal/alerts` only |
| Prometheus | Bearer token | `/metrics` only |

Passwords are hashed with bcrypt. Webhook signing secrets are encrypted with AES-256-GCM, because the gateway has to read them back to sign. Each value names the key that encrypted it, so that key can be rotated.

Every change made through the dashboard API writes a row to `audit_events` in the same transaction. A row keeps the email of whoever did it, so it still makes sense after they are removed. Rows are kept for 365 days.

The dashboard and its API send a Content-Security-Policy and related headers. Proxied responses do not get them: those headers belong to the upstream. What an upstream cannot do is set or clear the dashboard cookie.

## Observability

Logs are structured JSON, and one request id and trace id follow a request through the gateway, the consumer, the alert and the webhook. `/metrics` serves Prometheus, and compose provisions a Grafana dashboard. OpenTelemetry export and Sentry are optional and off by default. Sentry gets the error, method and URL, never headers or bodies.

## Deployment

Each process has a multi-stage, non-root image with a health check. `docker-compose.yml` runs the whole system as a demo with public credentials, and is not a production configuration. There is no production one yet: see Phase 5 of the [plan](IMPROVEMENT_PLAN.md).

## Not supported

WebSocket upgrades are not proxied. Response streams, including server-sent events, are passed through, but an upstream that sends nothing for `UPSTREAM_TIMEOUT_MS` (30 seconds by default) is cut off.

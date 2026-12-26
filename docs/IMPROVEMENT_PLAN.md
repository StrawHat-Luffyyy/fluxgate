# FluxGate improvement plan

This is the only roadmap. It says what is done, what is next, and what has not been verified.

Goal: a product that can be run in production and defended line by line. Every claim must be traceable to code, a test, or a run someone can repeat.

Status key: `[x]` done and verified, `[~]` done with a stated limitation, `[ ]` not done yet, `[-]` deliberately not done (reason given).

## Where things stand

An audit in December 2026 found a sound foundation, so this is hardening and targeted redesign, not a rewrite. Each phase ships as its own PR and leaves `main` deployable.

| Phase | Goal | Status |
| --- | --- | --- |
| 0 | Trustworthy baseline: safe dependencies, correct error attribution, truthful docs | Done, see its limits below |
| 1 | Security hardening | Done, see its limits below |
| 2 | Resilience and performance | Next |
| 3 | Detection that earns trust | Not started |
| 4 | Product and design | Not started |
| 5 | Deployment readiness | Not started |

## Findings, by priority

| # | Finding | Evidence | Phase |
|---|---|---|---|
| **P0** | Vulnerable dependencies: 7 critical, 37 high. Many come from two unused packages (`@opentelemetry/auto-instrumentations-node`, `pg`) | *measured*, `pnpm audit`; not all are reachable here | 0 |
| **P0** | Password hashing blocks the event loop: 20 concurrent logins stall **all proxying for 2.0 s** | *measured*; `bcryptjs` in `src/services/auth.service.ts` | 0 |
| **P0** | Sessions cannot be revoked (24 h JWT; logout only clears the cookie). No password change; the admin who adds a member knows their password for good | `src/services/auth.service.ts`, `team.service.ts` | 1 |
| **P0** | Every invalid API key reaches Postgres on a shared 10-connection pool: an unauthenticated DoS path | `src/middleware/auth.ts` | 1 |
| **P1** | A client disconnect is recorded as a 502 and sent to Sentry, inflating tenants' error rates | *measured*; `src/proxy/handler.ts` | 0 |
| **P1** | A Postgres failure during route lookup is reported as "upstream unreachable" | `src/proxy/handler.ts` | 0 |
| **P1** | Hung (not refused) Redis adds up to ~1.75 s per request: no breaker, up to 7 sequential 250 ms timeouts | `src/redis/*`, contradicts ADR 0001 | 2 |
| **P1** | An upstream can set the dashboard's session cookie, because both share an origin | `src/proxy/handler.ts` | 1 |
| **P1** | Detection: a GET taking 300 ms to 14 s scores normal, about 1% of normal traffic is flagged, and status, route and rate are ignored. No precision or recall figures exist | *measured* | 3 |
| **P1** | Consumer tops out near 99 msg/s; scoring in batches reached 43,000 msg/s | *measured* | 3 |
| **P1** | No request explorer, although `request_logs` already holds the data | `frontend/`, `src/routes/analytics.ts` | 4 |
| **P1** | Only the gateway image is published, with no migration step, production config, runbook or alert rules | `.github/workflows/deploy.yaml` | 5 |
| **P2** | No security headers, per-account login throttle, audit log, key versioning or webhook secret rotation | `src/app.ts`, `throttle.ts`, `secretBox.ts` | 1 |
| **P2** | Missing indexes on tenant and retention columns; webhook sweeper can starve stuck rows; one slow receiver can fill all 10 worker slots | `src/db/schema.ts`, `webhookWorker.ts` | 0, 2 |
| **P2** | Four docs describe technology that does not exist (ONNX, Cloudflare, Better Auth); the Postman file calls removed endpoints | `docs/`, `fluxgate.postman_collection.json` | 0 |

## Phase 0: Trustworthy baseline

- [x] Removed two unused packages, `@opentelemetry/auto-instrumentations-node` and `pg`. Upgraded Next, Hono, `@hono/node-server`, Zod and Vitest, and the vulnerable packages under them. `pnpm audit` went from 112 advisories (7 critical, 37 high) to 5, all moderate. Two of those are in production dependencies, both under BullMQ
- [x] Password hashing moved from `bcryptjs`, which runs on the event loop, to `@node-rs/bcrypt`, which runs on the thread pool. Existing hashes still verify, and a test checks that with hashes `bcryptjs` made
- [x] A client that hangs up is recorded as 499. It was a 502, which raised the tenant's error rate and was sent to Sentry
- [x] A database failure during route lookup answers 503 `ROUTING_UNAVAILABLE`. It was a 502 that blamed the upstream
- [~] Migration `0003` adds five indexes for tenant lookups, cascades and retention. It uses plain `CREATE INDEX`, which blocks writes to a table while it builds. That is brief on small tables. On a large `webhook_deliveries`, create its two indexes by hand first, with `CONCURRENTLY` and the same names. The migration then skips them
- [x] Browser test for deleting a route no longer races the request it checks
- [x] `pnpm demo` no longer fails on a slow connection. pnpm checks every locked package against large registry metadata, which each image downloaded separately with a one minute limit. The images now share that download, and the limit is five minutes. The check itself stays on
- [x] `Architecture.md` and `RequestLifecycle.md` rewritten from the code. `Project.md`, `ProjectRoadmap.md` and the outdated Postman collection removed

**Acceptance, checked on 26 December 2026:**

| Criterion | Result |
| --- | --- |
| `pnpm audit --prod` shows no critical or high | Met: 2 moderate, `semver` and `cron-parser`, both under BullMQ |
| 20 concurrent logins stall the event loop under 50 ms | Met: 16 ms worst of 10 runs, from about 2,300 ms. Password checks only, on the laptop described in the README. The unit test allows 300 ms so that a busy CI machine does not fail it |
| A disconnect is not a 5xx | Met: tested over a real socket |
| A database failure is a 503 | Met: tested with a failing route lookup |
| No document names an unused technology | Met. `Decisions.md` still mentions Cloudflare Workers, as a dated reason for choosing Hono |

Each new test was also run with its fix removed, and failed. `pnpm demo` was run on a database from before this phase: the migration applied, and new traffic produced an anomaly and delivered webhooks.

## Phase 1: Security hardening

**Goal:** an admin can cut off access immediately, and strangers cannot cheaply exhaust the gateway.

- [x] **Sessions:** a `sessions` table, read in the query that already ran on every dashboard request. Logout really ends the session, and the account page lists sessions, ends one, or ends all the others
- [x] **Passwords:** each person can change their own, which ends their other sessions. An admin no longer sets anyone's password: they pass on a link that works once, for 7 days (invite) or 24 hours (reset). Changing a password, or signing out everywhere else, also cancels an unused reset link. `POST /team` is replaced by `POST /team/invites`
- [x] **Throttling:** an unknown API key is remembered for 30 seconds, and an address gets 100 failures a minute. An account gets 20 failed passwords in 15 minutes, whatever addresses they come from. A key that worked in the last 24 hours never counts as a failure, so a flood of bad keys cannot shut out clients behind the same address
- [x] **Cookies and headers:** an upstream can no longer read, set or clear the dashboard cookie, which is `__Host-Fluxgate_session` in production. Headers named by `Connection` are dropped in both directions. The API and dashboard send a Content-Security-Policy, HSTS, `nosniff`, frame and referrer policies
- [x] **Secrets:** stored secrets name their encryption key, so it can be rotated (`pnpm secrets:reencrypt`). A webhook secret can be rotated, and the old one keeps signing for 24 hours
- [x] **Audit log:** every change writes a row to `audit_events` in the same transaction, and admins read them at `GET /audit`. The screen for it is in Phase 4. Creating a workspace is not recorded, because it is the first thing in it
- [x] **Sentry**, found during the review: with `SENTRY_DSN` set, it was sent whole requests, with API keys, session cookies, passwords and tenants' bodies. It now gets the error, method and URL only. If you have used Sentry with this gateway, treat what it stored as exposed
- [~] **Supply chain:** actions pinned by SHA, read-only tokens by default, Dependabot, CodeQL, an audit gate, and Python packages locked by hash. The new workflows first run on GitHub with this phase's pull request. The Python audit has one written exception, PYSEC-2024-110 in scikit-learn. It is in a class this project does not use, and the fix cannot load the current model, so it goes with the retraining in Phase 3

**When deploying this:**

- Everyone signs in once more, because sessions from before are not in the table.
- Replace scripts that call `POST /team`.
- Webhook receivers need no change until a secret is rotated. Then they must accept a request if any `v1` value matches.
- The migration only adds tables and columns, so the previous version still runs on the new database. After a rollback everyone signs in again, and webhook endpoints created or rotated since the upgrade must be recreated: their stored secrets name a key, which the previous version cannot read.

**Acceptance, checked on 27 December 2026:**

| Criterion | Result |
| --- | --- |
| A revoked session or removed member fails on the next request | Met: tested for logout, ending a session, password change, reset, demotion and removal |
| 1,000 requests with one bad key cause at most one database lookup per cache window, and random keys are throttled | Met: one query for 1,000 requests, and an address trying 300 keys caused 100 queries |
| An upstream cannot set or read the dashboard cookie | Met: tested over real sockets, including unusual spellings and a cookie without a name |
| Every admin mutation writes one audit row | Met: a test makes every such request, and fails if a new route is missing from it |
| New tables are covered in `tenant-isolation.test.ts` | Met for sessions, invites, reset links, audit events and secret rotation. A session is also out of reach for colleagues in the same workspace |
| `/security-review` leaves no high finding open | Met: it found one high and one medium, both in this phase's own code, both reproduced with a test and fixed |

The two findings: an upstream could hide `Content-Encoding` through the new `Connection` handling, which left a wrong `Content-Length` on the response, and behind a proxy that shares connections that could have mixed up clients' responses. And an unused reset link survived a password change.

Removing 50 of the fixes one at a time made a test fail each time. The first run missed one, an admin demoted while creating an invite, which now has a test.

`pnpm demo` was run on the database from Phase 0: the migration applied, inviting and removing a member, logout, the audit log and both security policies worked, and new traffic produced an anomaly and delivered webhooks.

**Not verified:** the response mix-up was not tried against a real reverse proxy. The dashboard's Content-Security-Policy was tested in Chromium only. The limits per address and per account are reasoned choices, not measured against real traffic. Without `TRUST_PROXY`, everyone behind a load balancer shares one address, so set it there.

## Phase 2: Resilience and performance

**Goal:** a slow dependency or tenant cannot degrade everyone else.

- [ ] Close a cache race found in Phase 0: a lookup already in flight when a route is deleted or a key is revoked can write the old value back after the invalidation, so it lives until its TTL (300 s for routes, 60 s for keys).
- [ ] Redis circuit breaker, plus a short in-process cache for keys and routes with pub/sub invalidation. Extend the pattern already in `src/services/rateLimitConfig.service.ts`. This also removes two Redis round trips per request.
- [ ] Proxy through `undici.request` with compressed bodies passed through, keeping `guardedFetch`'s SSRF dispatcher.
- [ ] Per-tenant upstream concurrency cap. Webhook fairness: per-endpoint cap and an ordered sweeper that skips rows already in backoff.
- [ ] Retention in small batches behind an advisory lock; single-flight on analytics. Minute rollups **only if** the 7-day overview exceeds 500 ms p95 at 5 million rows.
- [ ] Metrics separating upstream latency from gateway overhead, buckets up to 30 s, handlers for unhandled rejections, keep-alive longer than the load balancer's.
- [ ] Key rotation grace period, key last-used time, optional per-key rate limits.

**Accept when:** with Redis hung, added latency is under 300 ms on the first request and under 10 ms once the breaker opens; a revoked key stops working on all instances within 5 s even if pub/sub is lost; throughput beats the committed benchmark by at least 30%, or the result is reported with its profile; one slow receiver does not delay another tenant's webhooks.

## Phase 3: Detection that earns trust

**Goal:** catch real incidents, stay quiet otherwise, and prove both with numbers.

- [ ] **Evaluate first:** extend `ai-service/evaluate.py` and `synthetic.py` with labelled scenarios (error spike, latency regression, traffic surge, credential stuffing, payload outlier). Record today's precision, recall and alerts per 10,000 normal requests.
- [ ] **Window detectors:** per tenant and route, on error rate, latency and volume, against a robust baseline (median and MAD) with a minimum sample size. Events already carry status and route, and Kafka is keyed by tenant, so the producer does not change.
- [ ] **Forest becomes a supporting signal** with a stricter threshold; the range guard stays.
- [ ] **Incidents:** group related alerts by tenant, route and signal, with cooldown and auto-resolve. One webhook on open and one on resolve instead of one per request.
- [ ] **Throughput:** poll, score and commit in batches; warm up SHAP at start; rebuild windows by replaying recent offsets with alerts muted.
- [ ] Consumer metrics: lag, throughput, alert failures, detector counts.
- [ ] Contract: change `alertSchema` in `src/routes/internal.ts` and `ai-service/alerts.py` together; new fields optional so either side can deploy first. Add an ADR that supersedes 0003.

**Accept when:** on held-out scenarios, recall is at least 0.9 and precision at least 0.8 per incident; normal traffic yields at most 1 incident per 100,000 requests; at least 2,000 msg/s on one consumer; a restart mid-incident neither duplicates nor loses it. Results stay labelled synthetic, because no real traffic exists to test on.

## Phase 4: Product and design

**Goal:** a dashboard that answers "is it healthy, what broke, what do I do?" and looks like FluxGate.

**Direction: evolve, not replace.** The structure, tokens and accessibility are sound, but the look is interchangeable with other tools. Keep Geist, the ink-coloured primary buttons and the gate mark. Build a signature from that mark: a traffic "flow" line that shows real passed, limited and failed volume, used in Overview, incidents and the landing page.

- [ ] Write `PRODUCT.md` and `DESIGN.md` through `impeccable`, then read its craft floor before any UI edit.
- [ ] **Overview:** lead with a health statement and one dominant traffic chart with incident markers; compact metrics with change against the previous period instead of five equal tiles.
- [ ] **Requests (new):** filter by route, status, key, latency and time; cursor pagination; detail panel; shareable URLs. Reuses the existing `request_logs` pagination approach from anomalies.
- [ ] **Anomalies:** incident timeline with plain-language cause, baseline against observed, affected requests, and model details collapsed. Label and URL stay the same.
- [ ] **Also:** an activity screen for the audit log, command palette, open-incident count in the nav, and a persistent setup checklist that builds on the existing no-traffic guide.
- [ ] **Motion:** 150 to 250 ms, only for state changes, with a real reduced-motion alternative.
- [ ] **Landing page at `/`** following `taste-skill` (which excludes dashboards, so it applies only here and to sign-in): real product screenshots, committed benchmark figures, no invented customers or claims. Signed-in users still go to `/overview`.

**Accept when:** in the demo, a new user goes from sign-up to first proxied request without docs, and an operator gets from overview to a failing request in three clicks; no serious axe violations on any page in either theme; no overflow at 360 px; touch targets at least 44 px on phones; landing LCP under 2.5 s and CLS under 0.1.

## Phase 5: Deployment readiness

**Goal:** someone else can deploy, observe, upgrade and recover it.

- [ ] Build, scan and publish all three images by digest with SBOM and provenance; deploy only after every test job passes; run migrations as a separate step before rollout.
- [ ] Production compose reference with TLS proxy, mounted secrets and resource limits. Provider-neutral, since no host is chosen.
- [ ] Runtime API URL for the dashboard, so one image moves between environments.
- [ ] Prometheus alert rules for error rate, fail-open, consumer lag, webhook backlog and dropped telemetry, each linked to a runbook entry.
- [ ] Runbook: deploy, rollback, key rotation, backup and a **rehearsed** restore.
- [ ] Type-check and lint backend tests; add tests for multiple instances, hung Redis, aborts and key floods.
- [ ] Refresh benchmarks, screenshots, README, OpenAPI and `CLAUDE.md`; add `SECURITY.md`.

**Accept when:** a clean machine reaches a working TLS deployment using only the docs; rollback and restore have been carried out and timed; each alert has been triggered once on purpose.

## Not doing

Microservices or Kubernetes, replacing Kafka or Hono, deep learning, billing, SSO, email delivery, WebSocket proxying (documented as unsupported), or a component library swap. None fixes a problem found here. `kafkajs` is unmaintained but working, so it is tracked, not replaced.

## Not verified

- Multi-instance load: the benchmark runs one gateway process
- Neon: migrations have not been applied to the real database, which was set up with `db:push`, so the first migration may conflict

## History: the first improvement round

Finished in November 2026. Kept because it records why the code is the way it is. File names are from that time.

### Defects found during the audit that were not in the original brief

| Defect | Location | Impact |
| --- | --- | --- |
| `POST /auth/register` accepts `tenantId` and `role` from the body | `auth.service.ts` | Anyone can become admin of any tenant |
| `POST /tenants` has no auth | `routes/tenants.ts` | Unauthenticated tenant creation |
| Path `//host` after the prefix replaces the upstream host in `new URL()` | `proxy/handler.ts` | Open proxy / SSRF |
| Upstream target URLs are not SSRF-checked; `fetch` follows redirects | `proxy/handler.ts` | SSRF via route config or redirect |
| Gateway API key forwarded upstream in `Authorization` | `proxy/handler.ts` | Credential leak to upstream |
| `GET /keys` returns `keyHash` | `keys.service.ts` | Hash disclosure |
| Route lookup calls Redis without a fallback | `proxy/handler.ts` | Redis outage gives 502, so "fail-open" was false |
| Query string read from client header `x-original-search` | `proxy/handler.ts` | Real query dropped, client controls upstream query |
| Base path of target URL dropped when a sub-path is present | `proxy/handler.ts` | Wrong upstream URL |
| `content-encoding` kept after `fetch` decompressed the body | `proxy/handler.ts` | Corrupt responses for gzip upstreams |
| No upstream timeout | `proxy/handler.ts` | Slow upstream pins connections forever |
| Rate-limit key uses the full path | `rateLimiter.ts` | Limit bypass by varying the path |
| Fixed 60s bucket TTL | Lua scripts | Bucket resets early when refill takes longer than 60s |
| `refillRate = 0` divides by zero | Lua scripts | `inf` passed to `math.ceil` |
| Metrics label uses raw path | `metrics.ts` | Unbounded label cardinality |
| `/debug-sentry`, `/test-rate-limit`, `/keys/protected` exposed | `app.ts`, `keys.ts` | Test routes in production |
| `SIGTERM` handler in `tracing.ts` calls `process.exit` | `tracing.ts` | Races and defeats graceful shutdown |
| Default `JWT_SECRET` accepted in production | `env.ts` | Forgeable sessions |
| Model trained on synthetic traffic where every request has about 500 request bytes | `train.py` | Every real GET (0 bytes) looks anomalous |
| Consumer auto-commits offsets and has no DLQ topic | `consumer.py` | README claims of at-least-once and DLQ were false |

### Phase 1: security and correctness

- [x] `POST /internal/alerts` requires an HMAC signature
- [x] `POST /keys` derives tenant from the session only
- [x] Remove unauthenticated `/auth/register`, `/tenants`; add `/auth/signup` and admin-only team management
- [x] Tenant isolation audit, cross-tenant tests against real Postgres
- [x] Role hierarchy in `requiredRole`
- [x] Per-tenant webhooks: HMAC signing, retries, dead-letter state, SSRF guard, delivery log
- [x] dotenv loaded by `env.ts`; tests never read `.env`
- [x] Hardcoded values moved to the env schema
- [x] Rename `slindingWindow.ts`
- [x] Kafka optional at startup, degraded health
- [x] Proxy defects from the table above

### Phase 2: real features

- [x] Per-tenant rate-limit config (Postgres, Redis cache, admin API and UI)
- [x] Real analytics from `request_logs` (batched writes, retention job)
- [x] Persisted anomalies with score and SHAP attribution, shown in the dashboard
- [x] AI service: env config, reconnects, JSON logs, `/health`, versioned models, documented data
- [x] `/health/live`, `/health/ready`
- [~] Graceful shutdown: implemented. Its test skips on Windows and runs in CI on Linux

### Phase 3: tests

- [x] Lua scripts tested against real Redis; Lua reimplementation mock deleted
- [x] Real pipeline e2e test: gateway, Kafka, consumer, alert, webhook
- [x] pytest for the consumer, run in CI
- [x] Load runner fails loudly; end-to-end section uses real HTTP with auth, rate limit, proxy
- [x] Coverage in CI with thresholds on gateway core

### Phase 4: observability and ops

- [x] One request id and trace id in the logs of the gateway, consumer, alert handling and webhook worker, and sent to the upstream as headers. Generated even with OpenTelemetry off, and asserted by the pipeline e2e test. Inbound `traceparent` is honoured only from a trusted proxy and on `/internal/alerts`
- [x] Prometheus metrics; the webhook queue depth gauge existed but was never set, and is now polled. Grafana dashboard provisioned by compose
- [x] Production Dockerfiles for gateway, frontend, ai-service: multi-stage, non-root, healthchecks
- [x] `pnpm demo`: the `full` compose profile, seed and live demo traffic
- [-] Metrics from ai-service: it has `/health` counters only. The brief lists gateway metrics, and adding a second scrape target was not needed for them
- [~] Webhook jobs re-enqueued by the sweeper log under a new trace and the delivery id, because the context is on the queue job and not in `webhook_deliveries`
- [~] With OpenTelemetry on, a locally started trace has a parent span that is never exported, so a backend shows a missing root span. Tracing is off by default
- [~] The queue depth gauge keeps its last value during a Redis outage
- [~] The consumer commits per message: about 130 messages/s in one informal reading in the demo stack, well under the gateway's measured throughput, so sustained peak traffic builds Kafka lag rather than losing data

### Phase 5: UI

- [x] Design tokens, light/dark, component set
- [x] Pages: login/signup, overview, routes, keys, rate limits, anomalies, webhooks, team
- [x] Playwright e2e, axe checks and browser verification
- [~] Tested with mocked responses: the stale-data banner and the `/auth/me` failure state. Not measured: layout shift. "Mobile" means a 390 px viewport in desktop Chromium
- [-] A signed-out visitor's brief view of the empty shell, and losing a one-time secret if a session expires while its dialog is open: left as known limitations, as they are not worth the complexity for a demo-scale dashboard. CSP headers were on this list until Phase 1 of the current plan added them

### Phase 6: docs

- [x] README rewrite with real benchmarks, methodology, screenshots
- [x] OpenAPI spec with a drift test, ADRs, CLAUDE.md gotchas updated
- [x] Interview talking points, resume bullets
- [-] GIF of the dashboard: the brief allowed screenshots or a GIF, and screenshots stay accurate with less effort

### Design decisions fixed up front

- **Analytics store:** raw `request_logs` in Postgres, written by a bounded in-process batcher, with a retention job. Simplest honest option; analytics do not depend on Kafka. Percentiles use `percentile_cont`.
- **Alert idempotency:** `anomalies` has a unique `(tenant_id, request_id)`, so Kafka redelivery creates no duplicate alert.
- **Webhook outbox:** a `webhook_deliveries` row is written before enqueueing; a sweeper re-enqueues rows left pending by a Redis outage.
- **Health semantics:** Postgres down means not ready (503) because auth needs it. Redis or Kafka down means ready but `degraded` (200), matching fail-open behaviour.
- **Performance finding:** the gateway path reaches about 4 to 7 percent of a bare upstream's throughput on one process, and absolute numbers vary about threefold between runs. A CPU profile found no single hotspot. See the README.
- **Test split:** `pnpm test` runs unit tests with no services. `pnpm test:integration` needs Postgres and Redis, and refuses any database that is not local and named `*_test`.

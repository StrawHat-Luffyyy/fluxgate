# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

FluxGate is a multi-tenant API gateway. Three parts live here: the Hono gateway (`src/`), a Next.js dashboard (`frontend/`), and a Python anomaly-detection consumer (`ai-service/`). `docs/IMPROVEMENT_PLAN.md` tracks what is done and what is not.

## Commands

pnpm workspace (root package is the gateway, `frontend` is the second package). Use pnpm; ignore `frontend/package-lock.json`.

```bash
docker compose up -d --wait postgres redis redpanda   # :5432, :6379, Kafka on :19092
pnpm db:migrate                              # apply drizzle/ to DATABASE_URL
pnpm dev                                     # gateway on :3000, tsx watch, NODE_ENV=development
pnpm test                                    # unit tests, no services
pnpm test -- tests/unit/path.test.ts         # one file; add -t "name" for one test
pnpm test:integration                        # real Postgres and Redis, unit tests too
pnpm test:coverage                           # the same, enforcing thresholds
pnpm test:e2e                                # real gateway and Python consumer processes
pnpm bench                                   # real benchmarks, needs k6; writes docs/benchmarks/
pnpm demo                                    # the whole system in Docker, seeded, with live traffic
pnpm demo:reset                              # recreate the demo tenant; pnpm demo:down stops it
pnpm typecheck                               # src, tests and scripts; `pnpm exec tsc --noEmit` is src/ only
pnpm lint                                    # the same; the frontend has its own
pnpm build                                   # tsc to dist/
pnpm db:generate                             # create a migration from src/db/schema.ts
pnpm secrets:reencrypt                       # second step of rotating SECRETS_ENCRYPTION_KEY, see README
pnpm --filter frontend dev --port 3001       # dashboard; CORS_ORIGINS defaults to :3001
pnpm --filter frontend lint
pnpm --filter frontend build
pnpm --filter frontend test:e2e              # Playwright against a real gateway; ports 3005 and 3006
```

Python, run from inside `ai-service/`:

```bash
python -m venv --system-site-packages .venv
.venv/Scripts/pip install -r requirements-dev.txt
.venv/Scripts/python -m pytest
.venv/Scripts/python train.py       # writes a new version under models/
INTERNAL_ALERT_SECRET=... .venv/Scripts/python consumer.py
```

## Architecture

### Request path through `/gateway/*`

`authMiddleware` → `telemetryMiddleware` → `rateLimiterMiddleware(resolveRateLimitConfig)` → `proxyHandler` (wired in `src/routes/gateway.ts`).

1. **Auth** hashes the bearer API key and looks it up through `lookupCache` (`src/redis/lookupCache.ts`), which routes and rate limits use too: an in-process cache, then Redis, then Postgres. An answer is used for 4s, and changes are announced over pub/sub, so a revoked key stops everywhere within 5s even if the message is lost. With Postgres down, a key checked in the last 60s still works, and otherwise auth fails closed with 503. Keys are remembered for 24h, so that a known key is never counted as a failed attempt. Unknown keys are cached for 30s, and 100 failures a minute from one address give 429.
2. **Telemetry** wraps everything after auth, so 429s and upstream failures are recorded. It emits after the response body finishes, and never awaits I/O.
3. **Rate limit** runs a Lua script in Redis, using Redis time, with one bucket per tenant, and one per API key that has a limit of its own. The key's is checked first, and a request must pass both. Config is in `rate_limit_configs` and `api_keys.rate_limit`. Any Redis error fails open with `X-RateLimit-Fallback: fail-open`. This is deliberate. A circuit breaker (`src/redis/breaker.ts`) skips a Redis that hangs, and must not mistake a busy event loop for one: that would switch the limiter off in a burst.
4. **Proxy** takes the first path segment after `/gateway` as the route prefix and resolves it to a target. All tenant-supplied URLs go through `src/lib/ssrf.ts` (`guardedRequest` for the proxy, `guardedFetch` for webhooks), which checks addresses at connection time and never follows redirects. A tenant can have `MAX_CONCURRENT_REQUESTS_PER_TENANT` requests in flight per process, and more get 429. The API key and session cookie are not forwarded, and an upstream cannot set our cookie.

### Telemetry and anomalies

`emitTelemetry` feeds two independent bounded buffers: `requestLogWriter` (batched into `request_logs`, the source of all analytics; 24h and 7d charts read hourly totals that a trigger keeps in `request_rollups` and `request_key_rollups`) and the Kafka producer (topic `gateway.traffic.logs`). Either can be down without affecting traffic or the other.

`ai-service` reads in batches and commits offsets after processing. `windows.py` compares each tenant and route with its own last hour. The Isolation Forest only confirms single outliers, and never raises an alert alone (ADR 0005). Alerts are HMAC-signed and POSTed to `/internal/alerts`. `recordAlert` groups them into `incidents`, at most one unresolved per tenant, route and signal, and creates webhook deliveries in the same transaction: one when an incident opens and one when it is resolved. `webhookWorker` delivers signed payloads, retries with backoff and marks rows `dead`; its sweeper re-enqueues rows left `pending` by a Redis outage.

`RequestFeatures` in `src/proxy/extractor.ts` is the wire contract with `parse_event` in `ai-service/scoring.py`. The alert body is `alertSchema` in `src/routes/internal.ts`. Change both sides together.

### Auth

- **API keys** (`middleware/auth.ts`): `Authorization: Bearer`, for proxied traffic.
- **Dashboard sessions** (`middleware/dashBoardAuth.ts`): JWT in an HttpOnly cookie, `__Host-Fluxgate_session` when `COOKIE_SECURE` is on and `Fluxgate_session` otherwise. It names a row in `sessions`, read with the role and tenant on each request, so deleting the row ends the session at once.

Both set `tenantId` on the Hono context, and every query must filter on it. `requiredRole("viewer")` allows that role and above. Tenants are created only through `POST /auth/signup`; other users only by accepting an invite from an admin (`/team/invites`, then `/auth/link/accept`). Invite and reset tokens are stored as hashes, shown once, and travel in the URL fragment.

Every change an admin or user makes calls `recordAudit` in the same transaction as the change. `tests/integration/audit.test.ts` fails on a mutating route it does not cover.

### Layout conventions

- Routes in `src/routes/` stay thin, validate with `parseBody` and `parseId` (`src/lib/validate.ts`), and call `src/services/*.service.ts`.
- Throw `AppError` for expected failures; `middleware/errorHandler.ts` turns it into the JSON error response.
- `app.ts` builds the app with no network binding, and `server.ts` does startup and shutdown. Tests call `app.request(...)` directly.
- Source is ESM with `NodeNext` resolution, so relative imports need a `.js` extension, including in tests.
- Add environment variables to the Zod schema in `src/config/env.ts`.

## Gotchas

- **`.env` may point at a real database.** `env.ts` loads it unless `NODE_ENV=test`, and it does not override variables already set. Any local command outside the test suites should set `DATABASE_URL` explicitly unless you mean to use `.env`. Integration and e2e tests refuse any database that is not local and named `*_test`.
- **Unset `NODE_ENV` means production**, which refuses to start without `JWT_SECRET`, `INTERNAL_ALERT_SECRET`, `SECRETS_ENCRYPTION_KEY` and `METRICS_TOKEN`. `pnpm dev` sets development.
- **Set rate limit headers on `c.res`, not with `c.header()`,** after `next()`: `c.header()` is lost when a handler returns a raw `Response`, as the proxy does.
- **Tests run `ALLOW_PRIVATE_TARGETS=true`** because upstreams are on localhost. `tests/integration/ssrf-blocked.test.ts` and `tests/unit/ssrf.test.ts` turn it off with `vi.hoisted`, which is the pattern to copy.
- **The model and every detection threshold come from synthetic data.** See `ai-service/README.md` for the limitations. Tune detectors on `evaluate.py --set dev` only, and give the held-out set a new seed if it influenced a change.
- **Browser tests need the `fluxgate_ui_test` database.** Create it once; migrations run at startup. They use Redis db 1 because a running demo's worker on db 0 would take their webhook jobs.
- **A `.next` folder from before a page was deleted breaks `next build`** with a missing-module type error. Delete `frontend/.next`.
- **Inbound `traceparent` is ignored** except behind `TRUST_PROXY` and on `/internal/alerts`, on purpose: a client choosing its trace id could join its logs to another tenant's.
- **`UI_TEST_*` variables point the browser tests at other local services and ports** (`frontend/e2e/constants.ts`), so that two runs do not collide.
- **The rollup trigger exists only in the migrations.** `db:push` leaves it out, and 24h and 7d charts then stay empty. Code that deletes and reinserts `request_logs` must also clear both rollup tables.
- **The demo seed is compose-only.** Its routes and encrypted secrets are valid only on the compose network, and `assertLocalDatabase` refuses other databases.
- **`ai-service/requirements*.txt` are generated.** Edit the `.in` file, then run the `uv pip compile` command at the top of the `.txt` file.
- **The dashboard's CSP needs a nonce per request** (`frontend/proxy.ts`), so every page renders dynamically and an inline script without the nonce is blocked.
- **The landing page's figures are a copy** of `docs/benchmarks/results.json` and `ai-service/README.md`, and `tests/unit/landing-figures.test.ts` fails when they differ. Its screenshots are imported files, so refreshing them needs a frontend build.
- **Incident wording, units and links are in `frontend/lib/incidents.ts`.** Signals, statistics and resolutions can be names it does not know, because the consumer can be newer.
- **`docs/openapi.json` must change with the routes.** `tests/unit/openapi.test.ts` fails on any route in only one of them.
- **SIGTERM tests skip on Windows**, where Node's `kill()` ends the process immediately. CI on Linux runs them.

## Frontend

`frontend/AGENTS.md` applies: this Next.js version (16) has breaking changes, so read the relevant guide in `node_modules/next/dist/docs/` before writing frontend code. `next dev` rewrites `frontend/AGENTS.md`, so restore it before committing.

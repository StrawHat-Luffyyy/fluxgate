# FluxGate

FluxGate is a multi-tenant API gateway. Tenants put their upstream services behind it and get API key auth, per-tenant rate limiting, request analytics, and incident alerts delivered as signed webhooks. It is a Hono gateway on Node, a Next.js dashboard, and a Python consumer that finds incidents in the traffic it reads from Kafka. Everything below can be checked against the code, a test, or a command you can run.

![Overview page of the FluxGate dashboard](docs/screenshots/overview-dark.png)

## Quickstart

You need Docker and pnpm. This builds and starts the whole system:

```bash
pnpm demo
```

| What | Where |
| --- | --- |
| Dashboard | <http://localhost:3001>, as `admin@fluxgate-demo.example.com` or `viewer@fluxgate-demo.example.com`, password `fluxgate-demo-password` |
| Gateway API | <http://localhost:3000> |
| Grafana | <http://localhost:3002>, no sign-in needed to view |
| Prometheus | <http://localhost:9090> |

`pnpm demo:down` stops it, and `pnpm demo:reset` recreates the demo tenant. The credentials and secrets are public and only for this demo, so all ports bind to loopback.

**What is real in the demo:** the seed creates a tenant and seven days of synthetic `request_logs`, so that charts have a history. A traffic generator then sends real requests through the real gateway, including an oversized response on each route, the first after about a minute. Every incident and webhook delivery you see came through the full pipeline.

## Architecture

```mermaid
flowchart LR
    Client -->|Bearer API key| Auth
    Browser[Dashboard] -->|Session cookie| API[Dashboard API]

    subgraph Gateway
        Auth --> Telemetry --> Limit[Rate limit] --> Proxy
        Telemetry -.->|never awaited| Buffers[Two bounded buffers]
        API
        Internal["/internal/alerts"]
        Worker[Webhook worker]
    end

    Auth <--> Redis[(Redis)]
    Auth <--> PG[(Postgres)]
    Limit <-->|Lua| Redis
    Proxy -->|SSRF guard| Upstream[Tenant upstream]
    Buffers -->|batched| PG
    Buffers --> Kafka[[Kafka]]
    API <--> PG
    Kafka --> Consumer[AI consumer]
    Consumer -->|HMAC signed| Internal
    Consumer -->|bad messages| DLQ[[DLQ topic]]
    Internal -->|incident + outbox, one transaction| PG
    Internal --> Queue[BullMQ]
    Queue --> Worker
    Worker -->|signed webhook| Receiver[Tenant receiver]
    Prometheus -->|scrape| Gateway
    Grafana --> Prometheus
```

### What happens to a request

1. **Auth** hashes the bearer key and looks it up, using an answer from Postgres for 4 seconds before asking again. While Postgres is down, one from the last 60 seconds still counts. With neither it answers 503: it fails closed. Unknown keys are cached too, and an address that keeps trying them gets a 429, so guessing does not reach the database.
2. **Telemetry** wraps everything after auth, so 429s and upstream failures are recorded too. It emits after the response body finishes, and never awaits I/O.
3. **Rate limit** runs a Lua script in Redis with one bucket per tenant, and one for each key that has a limit of its own, using Redis time so gateway clocks do not matter. The tenant's algorithm and limits come from Postgres, cached in process and in Redis. A Redis error lets the request through, with `X-RateLimit-Fallback: fail-open`.
4. **Proxy** resolves the first path segment to the tenant's route. The target goes through a guard that checks addresses at connection time, so DNS rebinding does not get past it, and never follows redirects. The API key and session cookie are not forwarded.

Afterwards, the consumer reads the request from Kafka and compares its route with that route's own last hour. If something is wrong, it POSTs an HMAC-signed alert. The gateway opens an incident, or adds to the open one, and stores it with its webhook deliveries in one transaction.

One request ID and trace ID follow this whole path through the logs of every process. `tests/e2e/pipeline.e2e.test.ts` asserts it.

## Features

- **Tenancy:** signup creates a tenant. Admins invite others by single-use link, and each person sets their own password. Admins and viewers have enforced roles. Tests in `tests/integration/tenant-isolation.test.ts` prove that cross-tenant access fails.
- **API keys:** create, rotate and revoke. Keys are stored as hashes and shown once. A rotated key stops at once or after a grace period, a key can have a rate limit of its own, and each shows when it was last used.
- **Rate limiting:** token bucket, leaky bucket or sliding window, chosen per tenant, and per key if it needs a stricter one.
- **Analytics:** traffic, p50/p95/p99 latency, error rate, rate-limit hits, top routes and top consumers, from real request logs.
- **Incident detection:** error rate, failed logins, latency and volume per route, plus single outliers. Alerts are grouped into incidents that resolve by themselves. The dashboard says what broke, since when, how far from usual it is, and which requests were affected.
- **Webhooks:** per-tenant endpoints with HMAC signatures, encrypted secrets that rotate without downtime, retries, a dead state, manual retry and a delivery log.
- **Account security:** sessions that can be listed and ended at once, password change and admin-issued reset links, login throttles per address and per account, and an audit log of every change, on the Activity page and at `GET /audit`.
- **Operations:** liveness and readiness endpoints, graceful shutdown, structured logs with trace IDs, Prometheus metrics, a provisioned Grafana dashboard, and non-root images with healthchecks.
- **Dashboard:** a health statement, a request explorer with shareable filters, a command palette and a setup checklist, with light and dark themes and role-aware actions.

| | |
| --- | --- |
| ![Incidents](docs/screenshots/anomalies-dark.png) | ![Webhooks](docs/screenshots/webhooks-dark.png) |
| ![Rate limits](docs/screenshots/rate-limit-dark.png) | ![Light theme](docs/screenshots/overview-light.png) |

## Benchmarks

Measured with `pnpm bench`, which needs k6. It aborts rather than reports if a dependency is down, the gateway degrades or any request fails a check. Full results and method: [`docs/benchmarks/results.md`](docs/benchmarks/results.md).

**Hardware:** a laptop with an Intel i5-12450H (12 logical cores) and 16 GB of memory, on Windows. k6, the gateway and the upstream shared that machine, and Postgres, Redis and Redpanda ran in Docker Desktop on it. The gateway was one Node process in production mode, with all of auth, rate limiting, proxying and telemetry on.

Requests per second, each row a 5 second ramp plus 20 seconds:

| Virtual users | Direct to upstream | Through gateway | Median through gateway | p99 through gateway |
| --- | --- | --- | --- | --- |
| 50 | 31,420 | 1,650 | 24 ms | 65 ms |
| 200 | 28,363 | 1,552 | 108 ms | 216 ms |
| 500 | 25,883 | 1,668 | 256 ms | 463 ms |

**How to read this:**

- **Treat the absolute numbers as rough.** In November, two runs of the same code differed by about three times ([faster](docs/benchmarks/results-faster-run.md), [slower](docs/benchmarks/results-slower-run.md)). The baseline with no gateway moved by the same factor, so it comes from the machine, though the cause was not identified. In every run the gateway delivered about 4 to 7 percent of the bare upstream's throughput.
- **Do not compare these with an older run** to see what a change did. For that, both versions ran in turn on the same day: the resilience work raised throughput by 47% at 50 clients and 62% at 200, as medians of three runs each.
- **That upstream does almost nothing,** so this is the gateway's own ceiling on one process. Real upstreams are slower, and the gap would be smaller.
- **[A CPU profile under load](docs/benchmarks/cpu-profile.md) found no single bottleneck.** Time is spread across Drizzle, undici, socket and log writes, and Hono, on one event loop that is nearly saturated. The next step is more processes, which has not been load tested here.
- **The last check found a bug.** Under 2,000 requests at once, the gateway took its own backlog for a Redis outage and let more than the limit through. That is fixed, with a test (`tests/integration/redis-hangs.test.ts`).

Rate limit enforcement over real HTTP: 2,000 requests against a limit of 500 gave exactly 500 served and 1,500 limited. The Lua scripts ran at tens of thousands of operations per second, also varying by machine state, and admitted exactly 1,000 of 5,000 racing calls over 16 connections in every run.

The previous 10,234 req/s claim in this README measured only `/health`, and has been withdrawn. The benchmark sets `ALLOW_PRIVATE_TARGETS=true` because its upstream is on localhost, so the SSRF address check is not in the measured path.

## Design decisions and trade-offs

The reasoning is in `docs/adr/`.

- **The rate limiter fails open, and auth fails closed** ([ADR 0001](docs/adr/0001-rate-limiter-fails-open.md)). A Redis outage should not take every tenant offline, but an unverified key must never reach an upstream. The cost is no rate limiting during an outage, so it has its own metric.
- **Telemetry is fire-and-forget** ([ADR 0002](docs/adr/0002-telemetry-never-blocks-traffic.md)). Two bounded buffers mean a Kafka or Postgres outage cannot block the telemetry step or affect the other sink. Postgres is still needed for auth and route lookups on a cache miss. The cost is that records can be lost, and a counter says how many. It is the wrong design for billing.
- **Window detectors per route, with an Isolation Forest in support** ([ADR 0005](docs/adr/0005-incidents-from-window-detectors.md)). Each route is compared with its own last hour, and alerts are grouped into incidents with one webhook at the start and one at the end. The cost is a delay of three to five minutes, and the accuracy on real traffic is unknown.
- **Transactional outbox for webhooks** ([ADR 0004](docs/adr/0004-webhooks-use-a-transactional-outbox.md)). A crash cannot lose a webhook, and unique `(tenant_id, request_id)` makes Kafka redelivery harmless. Tenants still see at-least-once delivery.

## Known limitations

- **Detection has never seen real traffic.** On synthetic held-out incidents it finds 95.5%, but only 82.5% of error spikes, because it misses rises on routes that often fail anyway. See `ai-service/README.md`.
- **The consumer keeps its windows in memory** and reads up to three hours again after a restart. It handled 27,000 to 42,000 messages/s in a local benchmark on a loaded machine.
- **One gateway process uses one core.** See the benchmarks. Several instances share state through Redis, but this repository has not load tested that setup.
- **24h and 7d latency percentiles are approximate,** within about 3%, because they come from hourly totals. Counts, error rates and averages are exact.
- **Webhooks to one endpoint go out two at a time,** so that a slow receiver cannot delay other tenants. A large burst to one endpoint therefore takes longer: 300 deliveries to a receiver that needs 50 ms took 11 seconds.
- **Signup reveals whether an email exists,** through a 409.
- **API error bodies are not uniform yet:** middleware and services differ slightly. The OpenAPI spec documents both shapes.
- **Browser preflight requests to `/gateway` get a 401,** so calling the gateway directly from a browser does not work.
- **Dashboard and API must share a site,** because the session cookie is `SameSite=strict`. The gateway sends no email, so an admin passes on invite and reset links. An only admin who forgets their password needs someone with database access.
- **Not yet proven outside this machine:** see the [testing](#testing) section.

## API

[`docs/openapi.json`](docs/openapi.json) is the OpenAPI 3.1 spec, and a test fails if it drifts from the routes in the code. To try the API in Postman, Insomnia or Bruno, import that file.

## Configuration

The gateway validates these at startup (`src/config/env.ts`). If `NODE_ENV` is unset it means production, and production refuses to start without the four required secrets.

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `production` | `pnpm dev` sets `development` |
| `PORT` | `3000` | Listen port |
| `LOG_LEVEL` | `info` in production, otherwise `debug` | Pino level |
| `DATABASE_URL` | local compose Postgres | Postgres |
| `REDIS_URL` | `redis://localhost:6379` | Redis |
| `REDIS_COMMAND_TIMEOUT_MS` | `250` | When the limiter gives up and fails open |
| `KAFKA_BROKER` | `localhost:19092` | Comma-separated brokers |
| `KAFKA_TOPIC` | `gateway.traffic.logs` | Telemetry topic |
| `JWT_SECRET` | dev value; **required in production** | Session signing, at least 32 characters |
| `INTERNAL_ALERT_SECRET` | dev value; **required in production** | Alert HMAC, shared with `ai-service` |
| `SECRETS_ENCRYPTION_KEY` | dev value; **required in production** | Encrypts webhook secrets |
| `SECRETS_ENCRYPTION_PREVIOUS_KEYS` | none | Old encryption keys, comma-separated, during a rotation |
| `METRICS_TOKEN` | none; **required in production** | Bearer token for `/metrics` |
| `CORS_ORIGINS` | `http://localhost:3001` | Dashboard origins |
| `COOKIE_SECURE` | `true` in production | Secure session cookie, named `__Host-Fluxgate_session`, and the HSTS header |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` and inbound `traceparent`. Set only behind a proxy you run |
| `ALLOW_PRIVATE_TARGETS` | `false` | Turns off SSRF protection. Refused in production unless `FLUXGATE_DEMO_MODE=true` |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Upstream timeout |
| `MAX_CONCURRENT_REQUESTS_PER_TENANT` | `512` | Requests in progress for one tenant, in each gateway process. Any more get 429 `CONCURRENCY_LIMIT` |
| `CLIENT_STALL_TIMEOUT_MS` | `60000` | How long a client may leave a response unread |
| `KEEP_ALIVE_TIMEOUT_MS` | `65000` | Keep above the idle timeout of a load balancer in front |
| `CACHE_INVALIDATION_CHANNEL` | from the Redis database number | Set only if gateways share a Redis server without sharing a database |
| `WEBHOOK_MAX_ATTEMPTS` | `6` | Attempts before a delivery is `dead` |
| `WEBHOOK_BACKOFF_MS` | `2000` | Base of the exponential backoff |
| `WEBHOOK_TIMEOUT_MS` | `5000` | Per-attempt timeout |
| `WEBHOOK_ENDPOINT_CONCURRENCY` | `2` | Deliveries sent at once to one endpoint, across all gateways |
| `WEBHOOK_TENANT_CONCURRENCY` | `5` | Deliveries sent at once for one tenant, across all gateways |
| `OTEL_ENABLED`, `OTLP_ENDPOINT` | `false`, local | OpenTelemetry trace export |
| `SENTRY_DSN` | none | Sentry |

The dashboard reads `PUBLIC_API_URL` when it starts, and falls back to the `NEXT_PUBLIC_API_URL` it was built with. The consumer's settings are in `ai-service/settings.py` and `ai-service/README.md`.

### Rotating secrets

**An API key,** without downtime: rotate it on the API keys page with a grace period, or `POST /keys/{id}/rotate` with `{"gracePeriodMinutes": 60}`. Both keys work until then.

**The encryption key.** Nothing stops working at any step.

1. Move the current `SECRETS_ENCRYPTION_KEY` to `SECRETS_ENCRYPTION_PREVIOUS_KEYS`, set a new one, and deploy every instance.
2. Run `pnpm secrets:reencrypt` with the same variables. It prints how many secrets it changed, and is safe to run again.
3. Remove `SECRETS_ENCRYPTION_PREVIOUS_KEYS` and deploy.

**A webhook signing secret.** Rotate it on the Webhooks page. For 24 hours, each request carries one `v1` value for the new secret and one for the old, as `t=<unix>,v1=<hex>,v1=<hex>`. A receiver must accept the request if any `v1` matches. One that reads only the first keeps failing until it has the new secret.

## Development

```bash
pnpm install
docker compose up -d --wait postgres redis redpanda
DATABASE_URL=postgresql://fluxgate:fluxgate@localhost:5432/fluxgate pnpm db:migrate
pnpm dev
pnpm --filter frontend dev --port 3001
```

`.env.example` lists every setting.

To deploy, see [`docs/Runbook.md`](docs/Runbook.md). To report a security problem, see [`SECURITY.md`](SECURITY.md).

## Testing

| Command | What it runs |
| --- | --- |
| `pnpm test` | Unit tests, no services |
| `pnpm test:integration` | Real Postgres and Redis, including every Lua script |
| `pnpm test:coverage` | The same, enforcing coverage thresholds |
| `pnpm test:e2e` | Real processes: gateway, Kafka, Python consumer, alert, webhook |
| `pnpm --filter frontend test:e2e` | Playwright in Chromium, against the real gateway |
| `.venv/Scripts/python -m pytest` in `ai-service/` | The consumer, including the shipped model |
| `pnpm bench` | Benchmarks, needs k6 |

Integration and e2e tests refuse any database that is not local and named `*_test`.

GitHub Actions runs all of these except the benchmarks on every pull request, plus the full Docker demo. The graceful shutdown test skips on Windows, so CI on Linux is where it runs.

**Not yet verified:** several gateway instances under load, and the migrations against a hosted database. [`docs/IMPROVEMENT_PLAN.md`](docs/IMPROVEMENT_PLAN.md) lists what is planned and what has not been checked.

## License

[MIT](LICENSE)

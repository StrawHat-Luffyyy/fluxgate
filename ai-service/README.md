# FluxGate AI service

Reads per-request telemetry from Kafka (`gateway.traffic.logs`), compares each route with its own
recent past, and POSTs HMAC-signed alerts to the gateway (`/internal/alerts`), which groups them into
incidents. The reasons are in [ADR 0005](../docs/adr/0005-incidents-from-window-detectors.md).

## Run

```bash
cd ai-service
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements-dev.txt   # Windows; use .venv/bin/python elsewhere

.venv/Scripts/python train.py                    # writes models/<version>/ and updates models/LATEST
export INTERNAL_ALERT_SECRET=...                 # required; same value as the gateway
.venv/Scripts/python consumer.py                 # http://localhost:8090/health and /metrics
.venv/Scripts/python -m pytest --cov=.           # tests (no Kafka needed)
.venv/Scripts/python evaluate.py                 # recall and precision on synthetic incidents
.venv/Scripts/python benchmark.py --brokers localhost:19092   # messages a second, needs Kafka
```

The `requirements*.txt` files pin every package by version and hash. They are generated: edit the
`.in` file, then run the `uv pip compile` command at the top of the `.txt` file.

Configuration is by environment variable, see `.env.example`: `KAFKA_BROKERS`, `KAFKA_TOPIC`,
`KAFKA_DLQ_TOPIC`, `KAFKA_GROUP_ID`, `ALERT_ENDPOINT`, `INTERNAL_ALERT_SECRET` (required, startup
fails without it), `MODEL_DIR`, `MODEL_VERSION` (default: contents of `models/LATEST`),
`HEALTH_PORT`, `LOG_LEVEL`, `RANGE_GUARD_MULTIPLIER`, and `REPLAY_MINUTES` (default 180), which is how
much is read again after a restart.

## What it detects

| Signal | Raised when | Judged by |
|---|---|---|
| `error_rate` | the share of 5xx is far above what is usual for the route | window |
| `auth_failures` | the same for 401 and 403 from the upstream, as in credential stuffing | window |
| `latency` | the median or the 90th percentile is far above what is usual | window |
| `volume` | the route gets several times its usual requests, rate-limited ones included | window |
| `payload` | one body is over 100 kB and over ten times the largest of the last hour on that route | request |

**Windows** (`windows.py`). Requests are counted per tenant and route in minutes of event time, which
is when the response was ready. A minute closes 15 seconds after it ends; later events are left out
and counted. It is compared with the median and MAD of the route's last 60 minutes with traffic.
Three minutes out of range open an episode (four for volume), and ten quiet minutes end it.

- A new route is silent for its first 15 minutes with traffic.
- Minutes of an episode are not learned. After two hours the new level is accepted as normal.
- A quiet route merges up to five minutes to reach the 20 requests it takes to judge one.
- At most 10,000 routes are held for a partition, and 200 for a tenant. At that limit we measured
  211 MB, and under a second to close a minute.

**Single requests** (`detection.py`). A body out of proportion for its route is reported if the range
guard or the Isolation Forest also finds it abnormal, at most five times a minute for a route; the
rest are counted in `occurrences`. The forest alone never raises an alert. The range guard also stands
in for the latency window on routes with too few requests for it.

## Behaviour

* **At-least-once, in batches.** Up to 1,000 messages are read, processed, and committed together,
  after everything found in them is delivered. The gateway recognises what it gets twice.
  * Malformed messages go to the `KAFKA_DLQ_TOPIC` topic as they were, with `x-dlq-error` and
    `x-dlq-source` headers. The rest of their batch is processed.
  * An alert that the gateway rejects for good (400, 422, or 404 with `TENANT_NOT_FOUND`) goes there
    too: the original message, or for a window, the alert itself.
  * If alerts or the DLQ cannot be delivered, the partition is paused and delivery is retried every
    5 seconds. Nothing is read or committed past it, and other partitions go on. `/health` reports
    `degraded`. 401, 403 and other 404s count as this, so a rotated secret or a wrong endpoint cannot
    drain alerts into the DLQ.
* **Restarts and rebalances.** The windows are in memory only. A consumer that is given a partition
  reads the last `REPLAY_MINUTES` before the committed offset again, without alerting, at most
  5 million messages. An incident that was open continues as the same one.
* **When traffic stops**, no event closes the last minutes. After 10 silent seconds the consumer asks
  the broker whether anything is waiting, and if not, closes them by the clock.
* **Clocks.** An event more than 5 seconds in the future is left out and counted. The gateways and the
  consumer need synchronised clocks.
* Retriable Kafka errors are logged and polling continues (librdkafka reconnects). Fatal errors
  exit non-zero. SIGINT/SIGTERM (and SIGBREAK on Windows) shut down cleanly. On Windows SIGTERM is
  only delivered through `os.kill`; Ctrl+Break / Ctrl+C are the practical triggers.
* Alerts are signed: `X-FluxGate-Signature: t=<unix s>,v1=<hmac_sha256(secret, "<t>." + body)>`
  over the exact bytes sent. For a single request, `traceparent`/`tracestate` from the Kafka headers
  are forwarded and `traceId` is logged. Logs are JSON, one object per line.
* `GET /health` returns `{status, modelVersion, kafkaConnected, lastMessageAt, processed, anomalies,
  dlq, alertFailures}`; HTTP 503 when the loop has not started or hit a fatal error. `anomalies`
  counts alerts sent. `kafkaConnected` turns true when a message arrives. After 15 s without one the
  consumer asks the broker, every 15 s, and the answer decides.
* `GET /metrics` has the same and more for Prometheus, listed in `metrics.py`. There are no tenant or
  route labels.

## Model, data and what the numbers mean

**The default training data is synthetic.** `synthetic.py` draws 20,000 rows from a hand-designed
mixture that imitates a generic JSON API:

* 50% GET-like: `requestByteSize = 0`, response bytes log-normal (median 3000 B, sigma 1.0), latency log-normal (median 60 ms, sigma 0.6)
* 20% POST-like: request bytes log-normal (median 800 B, sigma 0.8), response log-normal (median 400 B, sigma 0.7), latency median 120 ms, sigma 0.6
* 15% empty responses (204/304-like): 0 response bytes, latency median 30 ms, sigma 1.0 (wide, fast)
* 15% small error bodies (4xx/5xx-like): response median 150 B, sigma 0.6, latency median 40 ms, sigma 1.0
* 30% of the empty and error rows also carry a small request body (median 300 B)

Every parameter is an assumption, not a measurement of any real system. (The first version used ~500 request bytes on every request, so every real GET looked
anomalous; the second lacked empty and fast responses, so 204/304 responses were flagged.) Features go through
`log1p` before the forest because the raw values are heavy-tailed. SHAP takes those `log1p`
features as input and is keyed by the original feature names; `topFeatureValue` and `features` in
the alert are raw units. A SHAP value is in isolation-tree path length, not bytes or ms: the splits
a feature added to or removed from the average path. Negative means easier to isolate, so more
anomalous; positive means more normal.

**Contamination** (`0.001`) is the share of the training data the forest is told to treat as
outliers; it sets the decision threshold. It was 0.01 while the forest raised alerts by itself. It is a
chosen parameter, not a measured accuracy.

**Range guard.** Isolation Forest scores saturate beyond the training range, so `scoring.py` adds a
range guard: a feature above `RANGE_GUARD_MULTIPLIER` (default 10, `0` disables) times its training maximum
counts as abnormal even if the forest does not flag it. The maxima (`featureMax` in `metadata.json`)
come from the **synthetic** training data until the model is retrained on real traffic, so the limits
are currently (model `v4-synthetic-20261227`, 10x): requestByteSize 439,320 B, responseByteSize
1,192,380 B, latencyMs 14,480 ms. A route that regularly carries larger bodies is not affected,
because its own last hour has to agree.

**Messages not scored.** `rateLimited: true` and `upstreamCalled: false` (the gateway answered
itself) count towards volume and nothing else; a missing `upstreamCalled` is treated as true.
`latencyMs` is time until upstream response headers.

### Versioned artifacts

`models/<version>/model.joblib`, `baseline.joblib` (200 raw rows for SHAP) and `metadata.json`
(version, createdAt, sklearn/numpy/shap versions, feature names, hyperparameters, training source,
row count, sha256 of each artifact). Versions are immutable; `models/LATEST` names the newest.
joblib/pickle executes code on load, so `model_store` verifies the sha256 and refuses a mismatch;
still only deploy artifacts you trained yourself. It also refuses a model trained with another minor
version of scikit-learn, whose trees may not mean the same: run `train.py` again after an upgrade.

### Retrain on real traffic

Export from Postgres (table `request_logs`), then train:

```sql
\copy (SELECT request_bytes AS request_byte_size, response_bytes AS response_byte_size, latency_ms FROM request_logs WHERE upstream_called AND NOT rate_limited AND created_at > now() - interval '7 days') TO 'traffic.csv' CSV HEADER
```

```bash
python train.py --csv traffic.csv --version v5-real-20270101   # --version optional
```

The gateway keeps `request_logs` for 7 days, so that is the most this can export.
The CSV must have the header `request_byte_size,response_byte_size,latency_ms` and at least 100
usable rows. Then restart the consumer (or set `MODEL_VERSION`). Real traffic contains anomalies
already; contamination then means what it says.

### Evaluation (synthetic incidents only)

`python evaluate.py --set held-out`, model `v4-synthetic-20261227`: 40 generated incidents of each
kind, and 39 days of tenants with nothing wrong (4.96 million requests, with daily cycles, bursts,
short failures, flaky routes and scans). The thresholds were chosen on another set (`--set dev`) with
other seeds and narrower parameters. This set was run once, after they were final.

| Held-out set | Before: each request alerts | Now |
|---|---|---|
| Recall, all incidents | 0.395 | **0.955** (191 of 200) |
| Error spike | 0 | **0.825** |
| Latency regression | 0.975 | 0.95 |
| Traffic surge | 0 | 1.0 |
| Credential stuffing | 0 | 1.0 |
| Outsized bodies | 1.0 | 1.0 |
| Precision | 0.027 | **0.965** |
| False incidents for each 100,000 normal requests | 14,938 alerts | **0** |
| Median time to detect | | 3 to 5 minutes, bodies at once |

On the set used for tuning the new detectors have a recall of 0.965, a precision of 0.98, and 0.06 false
incidents for each 100,000 requests.

- 39 of the 40 login attacks also opened a `volume` incident on the same route. That is true, and is
  counted neither as a hit nor as a false alarm. Counted as false, precision is 0.81.
- **The 7 error spikes it misses** are on routes that already fail 4 to 17% of the time in bursts, with
  25 to 130 requests a minute. Two stay under the limit, which is high on such a route. In the others,
  each minute is judged by itself, and one minute is not enough evidence, even for a rise from 17% to
  80%. Minutes that are not flagged are also learned, so the limit rises while the problem goes on.
  Adding up the evidence of several minutes, and not learning suspicious ones, would help. We have not
  done it after seeing these results, because they would then no longer be held out.
- **These numbers are about generated traffic.** We wrote the generator, so it contains the
  difficulties we thought of. Real traffic has others, and nothing here measures them.

### Throughput

`python benchmark.py` against Redpanda in Docker, with one consumer and one partition of 300,000 messages:
27,000 and 42,000 messages a second in two runs, and 29,000 and 53,000 while rebuilding after a restart.
The machine (Windows 11) was running other work at the time, so take them as an order of magnitude.

## Known limitations

- **A spike shorter than about three minutes is not reported**, nor is anything in a route's first 15
  minutes.
- **A single slow request is not reported.** The window needs most, or the slowest tenth, of the
  requests of a route to slow down.
- **Guessed API keys are not visible here.** The gateway rejects them before it knows a tenant, so
  there is no telemetry. `auth_failures` is about the upstream's own logins.
- **Synthetic baseline.** The forest learned a generated distribution, not your traffic, and one model
  serves all tenants. It can only confirm or drop what a route's own history has already singled out.
- **An outlier of over ten minutes ago is usual.** A large body that comes back every quarter of an
  hour is reported once, and not again for as long as it is in the last hour.

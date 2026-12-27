# Runbook

How to deploy FluxGate, watch it, upgrade it and recover it. It uses the reference in `ops/production/`: one host with Docker Compose, a TLS proxy in front, and nothing else reachable from outside. Every procedure here has been carried out on one development machine. [Rehearsals](#rehearsals) has the measured times and what was not tested.

**Contents:** [Deploy](#deploy) · [Try it on one machine](#try-it-on-one-machine) · [Upgrade](#upgrade) · [Roll back](#roll-back) · [Rotate secrets](#rotate-secrets) · [Back up](#back-up) · [Restore](#restore) · [Alerts](#alerts) · [Deploy from GitHub](#deploy-from-github) · [Rehearsals](#rehearsals)

## Before you start

- A Linux host with Docker Engine and Docker Compose 2.24 or newer, 4 cores and 8 GB of memory. The limits in `compose.yaml` add up to just under 6 GB.
- Two DNS names on the same domain, such as `app.example.com` for the dashboard and `api.example.com` for the gateway, both pointing at the host. They must share a domain, because the session cookie is `SameSite=strict`.
- Ports 80 and 443 open. Nothing else needs to be.

Run every command below in `ops/production`, in a shell where this is set:

```bash
export COMPOSE_ENV_FILES=settings,images
```

| File | What it is | In Git |
| --- | --- | --- |
| `settings` | Names, ports and TLS. Copied from `settings.example` | No |
| `images` | The three images of one release, by digest | No |
| `secrets/` | One file per secret, made by `generate-secrets.sh` | No |
| `backups/` | Database dumps | No |

## Deploy

1. **Copy `ops/` to the host,** from the commit you are deploying.
2. **Get `images`.** Each run of the Release workflow has it as an artifact, and shows it in its summary. Before the first release, build the images yourself: see [Try it on one machine](#try-it-on-one-machine).
3. **Write `settings`:** `cp settings.example settings`, then edit it.
4. **Create the secrets.** This never overwrites one that exists.

   ```bash
   sh generate-secrets.sh
   ```

   Now copy `secrets/` somewhere safe that is not this host. Without `secrets_encryption_key`, the webhook secrets in a backup cannot be read.
5. **Start it.** Compose waits until every part is healthy, and starts the gateway only once the migrations have succeeded.

   ```bash
   docker compose up -d --wait
   ```

6. **Check it.** Open the dashboard, sign up, and add a route to a service you have. Create an API key and send a request:

   ```bash
   curl -i -H "Authorization: Bearer <key>" https://api.example.com/gateway/<prefix>/
   ```

   Add a webhook and press **Send test event**: its delivery must become `delivered`. Then open **Account** and look at the address of your own session. It must be your public address. If it is an address like `172.18.0.1`, Docker is hiding where clients come from, and they all share one throttle. The usual cause is an IPv6 client on a Docker network without IPv6: enable IPv6 on the `edge` network, or remove the host's AAAA records.

**Anyone who can reach the deployment can sign up,** because that is how tenants are created. To stop that once you have your own, add this to the API block of the `Caddyfile`, above `reverse_proxy`, and run `docker compose restart proxy`:

```
respond /auth/signup 403
```

**Behind a CDN or a load balancer,** read the comment in the `Caddyfile` first. Its two settings decide whose address gets throttled.

## Try it on one machine

This runs the same files with a local certificate authority. `compose.rehearsal.yaml` adds an upstream and webhook receiver, and binds everything to loopback. CI does this on every pull request.

```bash
# In the repository root
docker build -t fluxgate-gateway .
docker build -t fluxgate-frontend -f frontend/Dockerfile .
docker build -t fluxgate-ai-service ai-service

cd ops/production
export COMPOSE_ENV_FILES=settings,images COMPOSE_PATH_SEPARATOR=:
export COMPOSE_FILE=compose.yaml:compose.rehearsal.yaml
cp settings.rehearsal settings
printf '%s\n' GATEWAY_IMAGE=fluxgate-gateway FRONTEND_IMAGE=fluxgate-frontend AI_SERVICE_IMAGE=fluxgate-ai-service > images
sh generate-secrets.sh
docker compose up -d --wait

docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt ca.crt
node --env-file=settings rehearse.mjs
```

`rehearse.mjs` needs Node 22. It signs up, sends a proxied request, waits for a webhook and for a detected incident, and tries to forge its address. The dashboard is at <https://app.fluxgate.localhost:8443>, and the browser warns about the certificate because it does not know the local authority. `docker compose down -v` removes all of it, including the data.

## Upgrade

Read the release's notes for anything to do first. Then:

1. **Back up:** see [Back up](#back-up).
2. **Keep the way back,** then put the new release's `ops/` and `images` in place. `settings`, `secrets/` and `backups/` stay.

   ```bash
   cp images images.previous
   ```

3. **Migrate, while the old version keeps serving.** If this fails, stop here: nothing has changed, and the old version is still running. A `lock timeout` means that something held a table for more than 10 seconds, often a backup. Run it again later.

   ```bash
   docker compose pull
   docker compose run --rm --no-deps migrate
   ```

4. **Roll out:**

   ```bash
   docker compose up -d --wait
   ```

Do not skip step 3. `up` migrates too, but it stops the old gateway first, so a migration that fails or takes long would be an outage.

While the gateway is replaced, the proxy holds new requests for up to 20 seconds, so clients see a pause rather than errors.

## Roll back

The database stays on the new schema: migrations are written so that the previous version still runs on it, and there are no down migrations.

```bash
cp images.previous images
docker compose up -d --wait
```

If `compose.yaml` or the `Caddyfile` changed in the release, put back the old `ops/` too.

**From Phase 1 back to Phase 0** (migration `0004`), two things need attention:

- Everyone has to sign in again.
- Webhook endpoints created or rotated since the upgrade stop working, because their secrets name their encryption key and the old version cannot read that. Recreate them, or roll forward again. Nothing is lost by rolling forward: deliveries that failed can be retried from the dashboard.

If the new version damaged data, a rollback does not repair it. [Restore](#restore) a backup instead.

## Rotate secrets

Each rotation deletes the old file, lets `generate-secrets.sh` make a new one, and recreates the containers that use it. Compose does not notice a changed secret by itself, so `--force-recreate` is needed. Update your copy of `secrets/` afterwards.

**`jwt_secret`** signs sessions. Everyone has to sign in again.

```bash
rm -f secrets/jwt_secret && sh generate-secrets.sh
docker compose up -d --wait --force-recreate --no-deps gateway
```

**`internal_alert_secret`** is shared by the gateway and the consumer. Alerts sent while only one of them has the new value are refused and retried, so none are lost.

```bash
rm -f secrets/internal_alert_secret && sh generate-secrets.sh
docker compose up -d --wait --force-recreate --no-deps gateway ai-service
```

**`secrets_encryption_key`** encrypts tenants' webhook secrets. Deliveries continue throughout. The order matters: if the old key is gone before the second step, those secrets cannot be read again.

```bash
# 1. Add a new key, and keep the old one for reading.
cp -fp secrets/secrets_encryption_key secrets/secrets_encryption_previous_keys
rm -f secrets/secrets_encryption_key && sh generate-secrets.sh
docker compose up -d --wait --force-recreate --no-deps gateway

# 2. Re-encrypt. This is `pnpm secrets:reencrypt`, and it is safe to run again.
docker compose run --rm --no-deps gateway node dist/db/reencryptSecrets.js

# 3. Once a second run says "Re-encrypted 0 secrets", drop the old key.
rm -f secrets/secrets_encryption_previous_keys && sh generate-secrets.sh
docker compose up -d --wait --force-recreate --no-deps gateway
```

Backups made before step 2 still need the old key, so keep it for as long as you keep them.

**`postgres_password`:**

```bash
rm -f secrets/postgres_password secrets/database_url && sh generate-secrets.sh
docker compose exec -T postgres psql -U fluxgate -c "alter role fluxgate password '$(cat secrets/postgres_password)'"
docker compose up -d --wait --force-recreate --no-deps gateway
```

**`redis_password`:** delete it together with `redis_url`, then recreate `redis gateway`. This empties the caches and rate-limit buckets. **`metrics_token`:** recreate `gateway prometheus`.

**A tenant's webhook secret** is the tenant's to rotate, on the Webhooks page. Both secrets sign for 24 hours, and a receiver must accept a request if any `v1` value matches. **A tenant's API key** is rotated on the API keys page. An admin chooses there whether the old one stops at once, within about 5 seconds, or after a grace period, during which both keys work. Through the API it is `POST /keys/{id}/rotate`, with `{"gracePeriodMinutes": 60}` for a grace period.

If a secret has leaked, rotate it now, and also look for its use. For `jwt_secret`, a forged session still has to name a real row in `sessions`. For `secrets_encryption_key`, the webhook secrets it protected have leaked with it, so ask tenants to rotate theirs.

## Back up

The database is the only thing to back up, together with `secrets/`. Redis holds caches and a queue that is rebuilt from the database, Redpanda holds telemetry on its way to being scored, and the proxy requests new certificates.

```bash
mkdir -p backups && chmod 700 backups
name=backups/$(date -u +%Y%m%dT%H%M%SZ).dump
docker compose exec -T postgres pg_dump -U fluxgate -Fc fluxgate > "$name.partial" && mv "$name.partial" "$name"
docker compose exec -T postgres pg_restore --list < "$name" > /dev/null && echo "readable: $name"
```

Run this from a daily scheduled job at least, and copy the result off the host. You lose everything since the last one, so how often it runs is how much you can lose. Most of the size is `request_logs`, which is only seven days of analytics: add `--exclude-table-data=request_logs` for small, frequent backups in between.

A dump holds email addresses, password hashes and hashed API keys. Protect it like the database.

## Restore

**Decide first whether you need to.** Going back in time brings back what was undone since: revoked API keys, removed members, old passwords and ended sessions all work again. The steps below end the sessions, and show you the rest.

1. **Stop what writes.** The proxy keeps running and answers with errors.

   ```bash
   docker compose stop gateway ai-service
   ```

2. **Set the damaged database aside,** rather than dropping it, because it says what happened since the backup. Skip this if the host or its volume was lost: then run `docker compose up -d --wait postgres`, and there is an empty database already.

   ```bash
   docker compose exec -T postgres psql -U fluxgate -d postgres \
     -c 'alter database fluxgate rename to fluxgate_damaged' -c 'create database fluxgate'
   ```

3. **Load the backup, and end the sessions in it:**

   ```bash
   docker compose exec -T postgres pg_restore -U fluxgate -d fluxgate --exit-on-error < backups/<name>.dump
   docker compose exec -T postgres psql -U fluxgate -c 'delete from sessions' -c 'analyze'
   ```

   A backup from before Phase 1 has no such table, so that error can be ignored.

4. **Empty Redis,** which still holds keys and routes from after the backup, then **start everything.** This also applies any migration that is newer than the backup.

   ```bash
   docker compose up -d --wait --force-recreate --no-deps redis
   docker compose up -d --wait
   ```

5. **Undo it again.** List what changed after the backup was made, and repeat what matters, revoked keys and removed members first:

   ```bash
   docker compose exec -T postgres psql -U fluxgate -d fluxgate_damaged -c \
     "select created_at, tenant_id, actor_email, action, target_id from audit_events where created_at > '<time of the backup>' order by created_at"
   ```

6. **Check it** as in step 6 of [Deploy](#deploy). When nothing is missing, drop `fluxgate_damaged`.

Webhooks that were waiting when the backup was made are sent again. Receivers have to expect repeats in any case.

## Alerts

The rules are in `ops/prometheus/alerts.yml`. Prometheus is on the host's loopback address, port 9090: `ssh -L 9090:127.0.0.1:9090 <host>`, then <http://localhost:9090/alerts>. **No one is notified yet.** Choose where alerts go, run an Alertmanager for it, and add an `alerting` section to `prometheus.yml`.

To begin with any of them:

```bash
docker compose ps
docker compose logs --tail=100 gateway
docker compose exec gateway wget -qO- http://127.0.0.1:3000/health/ready
```

For the four whose names start with `FluxGateConsumer`, look at the consumer instead. It is the service `ai-service`, which finds incidents in the traffic that the gateway writes to Kafka (Redpanda here):

```bash
docker compose logs --tail=100 ai-service
docker compose exec prometheus wget -qO- http://ai-service:8090/metrics | grep -E '^fluxgate_consumer_(lag|messages|alerts|kafka)'
```

While one of those four fires, requests are still proxied, limited and recorded, and incidents that are already in the dashboard stay there. What is missing is new incidents, updates to open ones, and their webhooks. Traffic that was not read waits in Kafka for up to seven days, so they arrive late rather than never, except where an entry says otherwise.

### FluxGateDown

Prometheus has not been able to read the gateway's metrics for a minute. **No other alert about the gateway can fire until it can.**

- **The gateway is not running, or restarts in a loop:** its last log lines say why. `Invalid environment variables` lists each one. If it began with an upgrade, [roll back](#roll-back).
- **The gateway works, but Prometheus reports 401:** the two have different metrics tokens. Recreate both, as in [Rotate secrets](#rotate-secrets).
- **It was out of memory:** `docker inspect <container> --format '{{.State.OOMKilled}}'`. Raise the limit in `compose.yaml` and find out what grew.

### FluxGateHighErrorRate

More than 5% of proxied requests have ended in a 5xx for five minutes. That includes errors the upstreams sent themselves, so first find out whose they are:

```bash
docker compose exec -T postgres psql -U fluxgate -c \
  "select tenant_id, route_prefix, status_code, upstream_called, count(*) from request_logs
   where status_code >= 500 and created_at > now() - interval '15 minutes' group by 1, 2, 3, 4 order by 5 desc limit 20"
```

- **One tenant or route:** its upstream is failing (500 and 503), unreachable (502) or slow (504). Tell the tenant. Nothing here will fix it.
- **All of them, with 503 `AUTH_UNAVAILABLE` or `ROUTING_UNAVAILABLE`:** the gateway cannot reach Postgres. Those requests may not be in the table above. Check `docker compose logs postgres` and the disk.
- **All of them, right after an upgrade:** [roll back](#roll-back).
- **502 with "target is not allowed":** the upstream's name now resolves to a private address, and the SSRF guard refused it.

### FluxGateRateLimiterFailingOpen

Redis does not answer in time, so requests pass without a limit. This is [on purpose](adr/0001-rate-limiter-fails-open.md): traffic keeps flowing, but tenants are not protected from each other, and login throttling is off too.

- Check `docker compose logs redis` and `docker compose ps redis`. If it stopped, `docker compose up -d --wait redis`. The gateway reconnects within seconds.
- `OOM command not allowed` in the gateway's log means that Redis reached its 256 MB. Raise `maxmemory` and the container's limit together.
- If Redis runs but is slow, look for a host short of CPU or memory. The gateway waits `REDIS_COMMAND_TIMEOUT_MS` (250) for each command.

The alert ends about two minutes after the last request that passed this way.

### FluxGateTelemetryDropped

A buffer in the gateway filled up and records were thrown away. Proxying is not affected. What was dropped is gone. The `sink` label says which:

- **`kafka`:** those requests are never checked for anomalies. It takes 10,000 waiting messages to get here, so Redpanda has been unreachable for a while: check `docker compose logs redpanda` and its disk.
- **`postgres`:** those requests are missing from the analytics. Either 50,000 were waiting because Postgres is down or slow, or single rows were refused: look for `Dropped an unstorable request log`.

It clears by itself ten minutes after the last loss.

### FluxGateWebhookBacklog

More than 100 webhook deliveries have been waiting for ten minutes. They are safe in the database, and arrive late.

```bash
docker compose exec -T postgres psql -U fluxgate -c \
  "select e.tenant_id, e.url, d.last_error, count(*), min(d.created_at) as oldest from webhook_deliveries d
   join webhook_endpoints e on e.id = d.endpoint_id where d.status = 'pending' group by 1, 2, 3 order by 4 desc limit 20"
```

- **One endpoint with timeouts:** a slow receiver. It holds at most two workers, so other tenants are not delayed, but its own deliveries pile up. Ask the tenant to fix or disable it. To stop it yourself, set its `enabled_at` to null: its deliveries become `dead`, and can be retried later.
- **One endpoint and no errors:** more is being created for it than two at a time can send. If its receiver can take more, raise `WEBHOOK_ENDPOINT_CONCURRENCY`, and `WEBHOOK_TENANT_CONCURRENCY` if the tenant has several.
- **Many endpoints and no errors:** more is being created than ten workers per gateway can send. Look for a problem that opened incidents for many tenants at once.

The number comes from the queue in Redis. During a Redis outage it stands still, and deliveries wait in the database without being counted here.

### FluxGateConsumerDown

Prometheus could not read the consumer's metrics in most of the last five minutes: it is stopped, or it keeps crashing. **The other three alerts about it cannot fire meanwhile.**

```bash
docker compose ps -a ai-service
docker inspect "$(docker compose ps -aq ai-service)" --format '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}'
```

- **Its status is `exited` and it does not restart:** someone stopped it. `docker compose up -d --wait ai-service`.
- **It restarts in a loop:** the last lines of its log say why. `configuration error` names the setting, and `cannot load model` means a damaged image. If it began with an upgrade, [roll back](#roll-back).
- **`oom=true`:** it keeps an hour of figures for every active route. Raise its memory limit in `compose.yaml`.
- **It runs, and its log looks normal:** then it is Prometheus that cannot reach it. <http://localhost:9090/targets> shows the error.

After it starts, it first reads up to three hours again to rebuild its baselines, and then what was missed. The alert ends about three minutes after the consumer is back.

### FluxGateConsumerDisconnected

The consumer runs, but for two minutes Kafka has not answered it. **Events can be lost for good:** the gateway holds 10,000 while it cannot reach Kafka either, and then drops the oldest. [FluxGateTelemetryDropped](#fluxgatetelemetrydropped) fires when that begins.

```bash
docker compose ps -a redpanda
docker compose logs --tail=50 redpanda
docker compose exec redpanda rpk cluster health
```

- **Redpanda is stopped:** `docker compose up -d --wait redpanda`. The gateway and the consumer reconnect by themselves. The consumer may restart once while doing so.
- **Its log mentions disk space:** Redpanda stops accepting writes when the disk is nearly full. Free some space on the host.
- **Redpanda is healthy:** the consumer cannot reach it. `docker compose exec ai-service python -c "import socket; socket.create_connection(('redpanda', 9092), 5)"` prints nothing when the network is fine. If it is, `docker compose restart ai-service`.

### FluxGateConsumerBehind

For ten minutes, the messages waiting for the consumer have been more than it reads in a minute. New incidents are found late by about the time in the alert. `+Inf` means that it reads nothing although something is waiting.

```bash
docker compose exec redpanda rpk group describe fluxgate-ai-workers
docker stats --no-stream "$(docker compose ps -q ai-service)"
```

- **Lag falls from one look to the next:** it is catching up after an outage. Wait.
- **Lag grows and the consumer uses all the CPU it may:** there is more traffic than it can read. If its `cpus` in `compose.yaml` is below 1, raise it to that: one consumer cannot use more. Beyond that it takes a second consumer, and at most three, one for each partition of the topic. That has not been tried. Give each its own service and its own target in `prometheus.yml`, because with `--scale` Prometheus would read a different one each time. All of a tenant's traffic is in one partition, so it does not help when one tenant causes the load.
- **Lag grows in one partition only, and the CPU is idle:** something at its front cannot be finished. If [FluxGateConsumerAlertsFailing](#fluxgateconsumeralertsfailing) fires too, start there. `DLQ write failed` in the log means that Redpanda refuses writes: check its disk.
- **`rpk` shows no members:** the consumer has lost its place in the group. `docker compose restart ai-service`.

### FluxGateConsumerAlertsFailing

The consumer has found incidents that the gateway does not take. Either it has been failing for five minutes, and that partition waits until it succeeds, or the gateway has refused one for good.

```bash
docker compose logs --tail=500 ai-service | grep -E 'alert not delivered|alert rejected'
```

- **`HTTP 401`:** the two have different values of `internal_alert_secret`, usually because only one was recreated after a rotation. Recreate both, as in [Rotate secrets](#rotate-secrets). Clocks that differ by more than five minutes give the same error: compare `date` on the hosts, if there are several.
- **`HTTP 5xx`, or an error of the connection:** the gateway is down, or cannot write to Postgres. Look at its log and at its own alerts.
- **`alert rejected`:** these are not tried again, and **the incident is not in the dashboard.** `HTTP 404` means that the workspace no longer exists, which needs nothing. `HTTP 400` or `422` usually means that the two are not from the same release: bring them to the same one. What was rejected is in the dead-letter topic:

  ```bash
  docker compose exec redpanda rpk topic consume gateway.traffic.dlq --offset :end
  ```

Nothing has to be sent again by hand after a failure: the consumer goes on within seconds. After a rejection, the alert ends by itself ten minutes later.

## Deploy from GitHub

The Release workflow runs all tests on each push to `main`. Then it builds, scans and publishes the three images. Its last job, Deploy, is off, because no host has been chosen. To turn it on:

1. Create an environment named `production`, with a required reviewer.
2. Give it two secrets. `DATABASE_URL` is for the migration, which runs on GitHub's runner, so the database must be reachable from there. `DEPLOY_WEBHOOK_URL` is called afterwards, with the three images by digest as JSON: `sha`, `gateway`, `frontend` and `aiService`.
3. Set the repository variable `DEPLOY_ENABLED` to `true`.

This suits a managed database and a platform with a deploy hook. It does not fit the Compose reference, whose database cannot be reached from outside: there, use [Upgrade](#upgrade).

To check what an image was built from:

```bash
docker buildx imagetools inspect <image>@<digest> --format '{{ json .Provenance }}'
docker buildx imagetools inspect <image>@<digest> --format '{{ json .SBOM }}'
```

## Rehearsals

On 27 December 2026, following this page, on one Windows 11 machine with Docker Desktop that was busy with other work at the time. Times on a server will differ: measure your own.

The data was generated: 201 tenants, 2 million request logs, 100,000 deliveries and 100,000 anomalies. The database was 620 MB, and its dump 95 MB. "Traffic" is one tenant sending about 15 requests a second through the proxy.

| Procedure | Time | What clients saw |
| --- | --- | --- |
| First start, images already there | 22 s | |
| Backup | 12 s | Nothing. The slowest request took 78 ms |
| Backup without `request_logs` | 2 s, 10 MB | |
| Upgrade: migration `0004` | 3 s | Nothing |
| Upgrade: roll out | 12 s | No failed requests. Some waited, 4.9 s at most |
| Roll back from Phase 1 to Phase 0 | 13 s | No failed requests. Some waited, 6.9 s at most |
| Restore, damaged database set aside | 41 s | Errors throughout |
| Restore after losing every volume, from a backup older than migration `0004` | 55 s | Errors throughout |

Also carried out:

- A migration blocked by a lock gave up after 10 seconds, and the old version kept serving.
- Both caveats of the rollback to Phase 0 happened as described, and rolling forward again repaired the webhook.
- Every secret in [Rotate secrets](#rotate-secrets) was rotated. Sign-in, a proxied request and a webhook worked after each step.
- Each alert was made to fire in Prometheus, with the rules as they are: by stopping the gateway, sending 40% of requests to a failing upstream, stopping Redis, sending 13,000 requests with Redpanda stopped, and queuing 500 deliveries for a receiver that never answers in time.
- So were the four about the consumer, and each ended after the repair that its entry gives:

  | Alert | Cause | Fired after | Ended |
  | --- | --- | --- | --- |
  | `FluxGateConsumerDown` | An empty `internal_alert_secret`, so that it restarted 13 times | 4 min 50 s | About 2.5 min after it was back |
  | `FluxGateConsumerDisconnected` | Redpanda stopped | 2 min 26 s | 21 s after it was started |
  | `FluxGateConsumerBehind` | 5,000 messages a second, and 0.05 of a core to read them | 10 min over the threshold | 35 s after it got its core back, with 2.2 million messages read |
  | `FluxGateConsumerAlertsFailing` | `internal_alert_secret` rotated for the gateway only | 5 min 26 s after the first incident | 25 s after both were recreated, and the incident arrived |
  | The same | An incident of a workspace that does not exist | 5 min 19 s | 10 min after the rejection |

**Not tested:** a full disk, more than one consumer, a clean Linux server, certificates from Let's Encrypt, real DNS, clients' real addresses (Docker Desktop hides them), IPv6, a CDN in front, a database much larger than this one, and the Release workflow on GitHub.

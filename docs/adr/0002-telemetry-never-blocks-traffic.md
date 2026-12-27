# ADR 0002: Telemetry never blocks traffic, and may be lost

Status: accepted

## Context

Each gateway request produces a record used for analytics and for anomaly detection. If writing that record is part of serving the request, a slow database or a broker outage becomes a traffic outage.

## Decision

`emitTelemetry` never awaits I/O and never throws. It adds the record to two independent, bounded, in-process buffers:

- `requestLogWriter` batches rows into the `request_logs` table in Postgres, the source of all analytics.
- The Kafka producer publishes to `gateway.traffic.logs`, read by the anomaly consumer.

When a buffer is full, the oldest record is dropped and counted in `fluxgate_telemetry_dropped_total{sink}`.

Analytics live in Postgres, not in a separate columnar store, and are queried on their own small connection pool. The last hour reads raw rows. Longer ranges read hourly totals, which a trigger on `request_logs` keeps in the same transaction as the rows. A retention job bounds all of these tables.

## Consequences

- A Kafka or Postgres outage cannot block the telemetry step or affect the other sink. Postgres is still needed for auth and route lookups on a cache miss.
- Telemetry is at-most-once from the gateway's point of view. A crash loses what is in the buffers, and a long outage drops records. Analytics are therefore approximate during incidents, and the drop counter says by how much.
- This is the wrong design for billing or audit logs, which would need a durable write before responding.
- Percentiles over 24 hours and 7 days are approximate, within about 3%, because the hourly totals group latencies. Counts, error rates and averages are exact. Every insert into `request_logs` pays for the trigger.
- A consumer that falls behind builds Kafka lag rather than losing data. It reads and commits in batches.

-- Written by hand: Drizzle does not generate functions or triggers.
CREATE FUNCTION "add_to_request_rollups"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Several gateways write at once. Taking the rows in the same order avoids deadlocks.
  INSERT INTO "request_rollups" AS r
    ("tenant_id", "hour", "route_prefix", "latency_ms", "requests", "errors", "rate_limited", "latency_sum")
  SELECT
    "tenant_id",
    date_bin('1 hour', "created_at", 'epoch'::timestamptz),
    "route_prefix",
    CASE
      WHEN NOT "upstream_called" THEN -1
      WHEN "latency_ms" < 1 THEN 0
      ELSE round(exp(round(ln("latency_ms"::float8) / 0.05) * 0.05))::integer
    END,
    count(*),
    count(*) FILTER (WHERE "status_code" >= 500),
    count(*) FILTER (WHERE "rate_limited"),
    coalesce(sum("latency_ms") FILTER (WHERE "upstream_called"), 0)
  FROM "inserted_logs"
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT ("tenant_id", "hour", "route_prefix", "latency_ms") DO UPDATE SET
    "requests" = r."requests" + excluded."requests",
    "errors" = r."errors" + excluded."errors",
    "rate_limited" = r."rate_limited" + excluded."rate_limited",
    "latency_sum" = r."latency_sum" + excluded."latency_sum";

  INSERT INTO "request_key_rollups" AS k ("tenant_id", "hour", "api_key_id", "requests", "rate_limited")
  SELECT
    "tenant_id",
    date_bin('1 hour', "created_at", 'epoch'::timestamptz),
    "api_key_id",
    count(*),
    count(*) FILTER (WHERE "rate_limited")
  FROM "inserted_logs"
  GROUP BY 1, 2, 3
  ORDER BY 1, 2, 3
  ON CONFLICT ("tenant_id", "hour", "api_key_id") DO UPDATE SET
    "requests" = k."requests" + excluded."requests",
    "rate_limited" = k."rate_limited" + excluded."rate_limited";
  RETURN NULL;
END
$$;--> statement-breakpoint
-- Blocks writers until the migration commits, so that no row is missed or counted twice.
-- Meanwhile the gateways keep their rows in memory.
CREATE TRIGGER "request_logs_rollup" AFTER INSERT ON "request_logs"
  REFERENCING NEW TABLE AS "inserted_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION "add_to_request_rollups"();--> statement-breakpoint
-- The rows that are already there, with the same expressions as above.
INSERT INTO "request_rollups"
  ("tenant_id", "hour", "route_prefix", "latency_ms", "requests", "errors", "rate_limited", "latency_sum")
SELECT
  "tenant_id",
  date_bin('1 hour', "created_at", 'epoch'::timestamptz),
  "route_prefix",
  CASE
    WHEN NOT "upstream_called" THEN -1
    WHEN "latency_ms" < 1 THEN 0
    ELSE round(exp(round(ln("latency_ms"::float8) / 0.05) * 0.05))::integer
  END,
  count(*),
  count(*) FILTER (WHERE "status_code" >= 500),
  count(*) FILTER (WHERE "rate_limited"),
  coalesce(sum("latency_ms") FILTER (WHERE "upstream_called"), 0)
FROM "request_logs"
GROUP BY 1, 2, 3, 4;--> statement-breakpoint
INSERT INTO "request_key_rollups" ("tenant_id", "hour", "api_key_id", "requests", "rate_limited")
SELECT
  "tenant_id",
  date_bin('1 hour', "created_at", 'epoch'::timestamptz),
  "api_key_id",
  count(*),
  count(*) FILTER (WHERE "rate_limited")
FROM "request_logs"
GROUP BY 1, 2, 3;

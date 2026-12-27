CREATE TABLE "request_key_rollups" (
	"tenant_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"api_key_id" uuid NOT NULL,
	"requests" integer NOT NULL,
	"rate_limited" integer NOT NULL,
	CONSTRAINT "request_key_rollups_tenant_id_hour_api_key_id_pk" PRIMARY KEY("tenant_id","hour","api_key_id")
);
--> statement-breakpoint
CREATE TABLE "request_rollups" (
	"tenant_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"route_prefix" text NOT NULL,
	"latency_ms" integer NOT NULL,
	"requests" integer NOT NULL,
	"errors" integer NOT NULL,
	"rate_limited" integer NOT NULL,
	"latency_sum" bigint NOT NULL,
	CONSTRAINT "request_rollups_tenant_id_hour_route_prefix_latency_ms_pk" PRIMARY KEY("tenant_id","hour","route_prefix","latency_ms")
);
--> statement-breakpoint
DROP INDEX "webhook_deliveries_status_updated_idx";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "request_key_rollups_hour_idx" ON "request_key_rollups" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "request_rollups_hour_idx" ON "request_rollups" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_pending_due_idx" ON "webhook_deliveries" USING btree ("next_attempt_at") WHERE "webhook_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_pending_created_idx" ON "webhook_deliveries" USING btree ("created_at") WHERE "webhook_deliveries"."status" = 'pending';
CREATE TYPE "public"."incident_status" AS ENUM('open', 'acknowledged', 'resolved');--> statement-breakpoint
CREATE TABLE "incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"route_prefix" text NOT NULL,
	"signal" text NOT NULL,
	"status" "incident_status" DEFAULT 'open' NOT NULL,
	"detector" text NOT NULL,
	"summary" text NOT NULL,
	"statistic" text NOT NULL,
	"baseline" double precision,
	"threshold" double precision,
	"observed" double precision NOT NULL,
	"peak" double precision NOT NULL,
	"event_count" bigint DEFAULT 0 NOT NULL,
	"request_ids" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"resolution" text,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" text,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "anomalies" ADD COLUMN "incident_id" uuid;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incidents_one_open_idx" ON "incidents" USING btree ("tenant_id","route_prefix","signal") WHERE status <> 'resolved';--> statement-breakpoint
CREATE INDEX "incidents_key_created_idx" ON "incidents" USING btree ("tenant_id","route_prefix","signal","created_at");--> statement-breakpoint
CREATE INDEX "incidents_tenant_started_idx" ON "incidents" USING btree ("tenant_id","started_at","id");--> statement-breakpoint
CREATE INDEX "incidents_expiry_idx" ON "incidents" USING btree ("expires_at") WHERE status <> 'resolved';--> statement-breakpoint
CREATE INDEX "incidents_resolved_idx" ON "incidents" USING btree ("resolved_at");--> statement-breakpoint
ALTER TABLE "anomalies" ADD CONSTRAINT "anomalies_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "anomalies_incident_idx" ON "anomalies" USING btree ("incident_id");
CREATE TABLE "gpu_prices" (
	"gpu_type" varchar(50) PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"vram_gb" integer NOT NULL,
	"hourly_cents" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue_outbox" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_gpu_type";--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "min_vram_gb" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "execution_mode" varchar(20) DEFAULT 'balanced' NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "options" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "provider_used" varchar(50);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "region_used" varchar(50);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cost_breakdown" jsonb;--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "cloud_cost_usd" numeric(10, 6);--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "scope_fee_usd" numeric(10, 6);--> statement-breakpoint
ALTER TABLE "queue_outbox" ADD CONSTRAINT "queue_outbox_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_hash_idx" ON "api_keys" USING btree ("key_hash");--> statement-breakpoint
-- Phase 0 did not distinguish A100 memory sizes. Preserve the minimum capacity.
UPDATE "deployments" SET "gpu_type" = 'a100-40gb' WHERE "gpu_type" = 'a100';--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_gpu_type" CHECK ("deployments"."gpu_type" in ('auto', 'a10g', 'a100-40gb', 'a100-80gb', 'h100', 'l4'));

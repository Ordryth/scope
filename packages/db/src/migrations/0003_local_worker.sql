CREATE TABLE "webhook_outbox" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "max_attempts" SET DEFAULT 4;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "cost_usd" SET DATA TYPE numeric(16, 6);--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "cost_usd" SET DATA TYPE numeric(16, 6);--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "cloud_cost_usd" SET DATA TYPE numeric(16, 6);--> statement-breakpoint
ALTER TABLE "usage_records" ALTER COLUMN "scope_fee_usd" SET DATA TYPE numeric(16, 6);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "execution_rate_cents" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "execution_gpu_count" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "execution_token" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "attempt_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_outbox" ADD CONSTRAINT "webhook_outbox_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;
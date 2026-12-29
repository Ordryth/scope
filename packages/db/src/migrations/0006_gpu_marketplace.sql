CREATE TABLE "cloud_runs" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"pool_id" text NOT NULL,
	"spec" jsonb NOT NULL,
	"remote_id" text,
	"dispatch_at" timestamp with time zone,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "gpu_offers" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"region" text NOT NULL,
	"gpu" text NOT NULL,
	"vram" integer NOT NULL,
	"cards" integer NOT NULL,
	"instance_type" text NOT NULL,
	"hourly" integer,
	"spot_hourly" integer,
	"availability" text NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_gpu_type";--> statement-breakpoint
ALTER TABLE "outputs" DROP CONSTRAINT "outputs_storage_provider";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "placement" jsonb;--> statement-breakpoint
ALTER TABLE "cloud_runs" ADD CONSTRAINT "cloud_runs_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cloud_runs_poll" ON "cloud_runs" USING btree ("next_poll_at");--> statement-breakpoint
CREATE INDEX "gpu_offers_gpu" ON "gpu_offers" USING btree ("gpu");--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_gpu_type" CHECK ("deployments"."gpu_type" in ('auto','t4','l4','a10','a10g','a100-40gb','a100-80gb','h100','h200'));--> statement-breakpoint
ALTER TABLE "outputs" ADD CONSTRAINT "outputs_storage_provider" CHECK ("outputs"."storage_provider" in ('local', 's3', 'gcs', 'blob'));
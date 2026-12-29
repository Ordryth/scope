CREATE TABLE "job_plans" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"deployment" jsonb NOT NULL,
	"next_at" timestamp with time zone,
	"deadline" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "spot_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"provider" text NOT NULL,
	"region" text NOT NULL,
	"gpu" text NOT NULL,
	"spot" boolean NOT NULL,
	"hourly_micros" integer NOT NULL,
	"demand_micros" integer,
	"store" jsonb NOT NULL,
	"resumed_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text,
	"gpu_ms" bigint,
	"reason" text,
	CONSTRAINT "spot_attempt_ordinal" UNIQUE("job_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "spot_samples" (
	"offer_id" text NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"hourly" integer NOT NULL,
	CONSTRAINT "spot_sample_time" UNIQUE("offer_id","sampled_at")
);
--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_status";--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spot_attempts" ADD CONSTRAINT "spot_attempts_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_plans_due" ON "job_plans" USING btree ("next_at");--> statement-breakpoint
CREATE INDEX "spot_attempt_history" ON "spot_attempts" USING btree ("provider","region","created_at");--> statement-breakpoint
CREATE INDEX "spot_sample_age" ON "spot_samples" USING btree ("sampled_at");--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_status" CHECK ("jobs"."status" in ('pending', 'queued', 'running', 'interrupted', 'completed', 'failed', 'cancelled'));
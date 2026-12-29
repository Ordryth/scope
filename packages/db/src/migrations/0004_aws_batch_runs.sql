CREATE TABLE "batch_runs" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"request" jsonb NOT NULL,
	"dispatch_arn" text NOT NULL,
	"batch_id" text,
	"callback_token" uuid NOT NULL,
	"hourly_micros" integer NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "batch_runs_batch_id_unique" UNIQUE("batch_id")
);
--> statement-breakpoint
ALTER TABLE "usage_records" ADD COLUMN "provider" varchar(50);--> statement-breakpoint
ALTER TABLE "batch_runs" ADD CONSTRAINT "batch_runs_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "batch_runs_poll_idx" ON "batch_runs" USING btree ("next_poll_at");
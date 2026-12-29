CREATE TABLE "runner_tasks" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"connection_id" uuid NOT NULL,
	"spec" jsonb NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"download_pending" boolean DEFAULT false NOT NULL,
	"download_url" text,
	"download_updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "cloud_connections" ALTER COLUMN "role_arn" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_connections" ADD COLUMN "provider" text DEFAULT 'aws' NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_connections" ADD COLUMN "runner_digest" text;--> statement-breakpoint
ALTER TABLE "cloud_connections" ADD COLUMN "runner_profile" jsonb;--> statement-breakpoint
ALTER TABLE "runner_tasks" ADD CONSTRAINT "runner_tasks_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_tasks" ADD CONSTRAINT "runner_tasks_connection_id_cloud_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."cloud_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_tasks_connection" ON "runner_tasks" USING btree ("connection_id");
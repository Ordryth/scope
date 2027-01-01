ALTER TABLE "aws_notebook_connections" ADD COLUMN "deadline_shutdown" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD COLUMN "safety_warning" text;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "expires_at" timestamp with time zone DEFAULT now() + interval '1 hour' NOT NULL;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "launch_hash" text;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "cleanup_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "monthly_limit_action" text DEFAULT 'alert' NOT NULL;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD COLUMN "safety_warning" text;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "expires_at" timestamp with time zone DEFAULT now() + interval '1 hour' NOT NULL;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "launch_hash" text;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "cleanup_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "aws_notebook_sessions_reconcile" ON "aws_notebook_sessions" USING btree ("checked_at") WHERE "aws_notebook_sessions"."status" in ('starting','running','stopping');--> statement-breakpoint
CREATE INDEX "runpod_sessions_reconcile" ON "runpod_sessions" USING btree ("checked_at") WHERE "runpod_sessions"."status" in ('starting','running','stopping');
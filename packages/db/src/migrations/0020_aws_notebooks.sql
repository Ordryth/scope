CREATE TABLE "aws_notebook_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account" text NOT NULL,
	"region" text NOT NULL,
	"role_arn" text NOT NULL,
	"external_id" text NOT NULL,
	"launch_template_id" text NOT NULL,
	"launch_template_version" text NOT NULL,
	"availability_zone" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aws_notebook_connections_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "aws_notebook_connection_owner" UNIQUE("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "aws_notebook_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"instance_type" text NOT NULL,
	"gpu_name" text NOT NULL,
	"region" text NOT NULL,
	"hourly_usd" numeric(12, 6) NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"instance_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "aws_notebook_session_status" CHECK ("aws_notebook_sessions"."status" in ('starting','running','stopping','stopped','failed'))
);
--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD CONSTRAINT "aws_notebook_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD CONSTRAINT "aws_notebook_session_connection_fk" FOREIGN KEY ("user_id","connection_id") REFERENCES "public"."aws_notebook_connections"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "aws_notebook_active_session" ON "aws_notebook_sessions" USING btree ("user_id") WHERE "aws_notebook_sessions"."status" in ('starting','running','stopping');--> statement-breakpoint
CREATE INDEX "aws_notebook_sessions_user_created" ON "aws_notebook_sessions" USING btree ("user_id","created_at");
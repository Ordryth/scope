CREATE TABLE "password_credentials" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"verifier" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runpod_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"encrypted_key" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runpod_connections_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "runpod_connection_owner" UNIQUE("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "runpod_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"gpu_id" text NOT NULL,
	"gpu_name" text NOT NULL,
	"hourly_usd" numeric(12, 6) NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"pod_id" text,
	"encrypted_jupyter_password" text NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "runpod_session_status" CHECK ("runpod_sessions"."status" in ('starting','running','stopping','stopped','failed'))
);
--> statement-breakpoint
ALTER TABLE "password_credentials" ADD CONSTRAINT "password_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD CONSTRAINT "runpod_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD CONSTRAINT "runpod_session_connection_fk" FOREIGN KEY ("user_id","connection_id") REFERENCES "public"."runpod_connections"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runpod_active_session" ON "runpod_sessions" USING btree ("user_id") WHERE "runpod_sessions"."status" in ('starting','running','stopping');--> statement-breakpoint
CREATE INDEX "runpod_sessions_user_created" ON "runpod_sessions" USING btree ("user_id","created_at");
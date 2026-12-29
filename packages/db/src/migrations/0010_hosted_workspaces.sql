CREATE TABLE "browser_sessions" (
	"digest" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"role_arn" text NOT NULL,
	"region" text NOT NULL,
	"account" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"tested_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	CONSTRAINT "connections_tenant_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "login_flows" (
	"state" text PRIMARY KEY NOT NULL,
	"verifier" text NOT NULL,
	"nonce" text NOT NULL,
	"return_to" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "connection_config" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "provider_state" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "status_reason" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "provider_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "reserved_usd" numeric(16, 6);--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "requires_connection" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "identity_subject" text;--> statement-breakpoint
ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_connections" ADD CONSTRAINT "cloud_connections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."cloud_connections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_identity_subject_unique" UNIQUE("identity_subject");
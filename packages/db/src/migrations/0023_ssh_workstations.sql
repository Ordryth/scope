CREATE TABLE "ssh_workstations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"region" text NOT NULL,
	"gpu_type" text NOT NULL,
	"instance_type" text NOT NULL,
	"cards" integer NOT NULL,
	"hourly_usd" numeric(12, 6) NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"public_key" text NOT NULL,
	"host" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "ssh_workstation_state" CHECK ("ssh_workstations"."status" in ('starting','running','stopping','stopped','failed'))
);
--> statement-breakpoint
ALTER TABLE "ssh_workstations" ADD CONSTRAINT "ssh_workstations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ssh_workstations" ADD CONSTRAINT "ssh_workstations_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ssh_workstations" ADD CONSTRAINT "ssh_workstation_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."cloud_connections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ssh_workstation_active_user" ON "ssh_workstations" USING btree ("user_id") WHERE "ssh_workstations"."status" in ('starting','running','stopping');--> statement-breakpoint
CREATE INDEX "ssh_workstation_connection_idx" ON "ssh_workstations" USING btree ("connection_id","status");
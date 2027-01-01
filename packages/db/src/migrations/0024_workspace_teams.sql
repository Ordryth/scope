CREATE TABLE "workspace_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"email" varchar(255) NOT NULL,
	"token_digest" text NOT NULL,
	"role" text NOT NULL,
	"monthly_limit_cents" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workspace_invites_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "workspace_invites_role" CHECK ("workspace_invites"."role" in ('admin', 'member', 'viewer')),
	CONSTRAINT "workspace_invites_limit" CHECK ("workspace_invites"."monthly_limit_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_role";--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" DROP CONSTRAINT "aws_notebook_session_connection_fk";
--> statement-breakpoint
ALTER TABLE "runpod_sessions" DROP CONSTRAINT "runpod_session_connection_fk";
--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" DROP CONSTRAINT "aws_notebook_connection_owner";--> statement-breakpoint
ALTER TABLE "runpod_connections" DROP CONSTRAINT "runpod_connection_owner";--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "aws_notebook_connections" SET "org_id" = users.org_id FROM users WHERE users.id = "aws_notebook_connections".user_id;--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "aws_notebook_sessions" SET "org_id" = users.org_id FROM users WHERE users.id = "aws_notebook_sessions".user_id;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "team_workspace" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "runpod_connections" SET "org_id" = users.org_id FROM users WHERE users.id = "runpod_connections".user_id;--> statement-breakpoint
ALTER TABLE "runpod_connections" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "runpod_sessions" SET "org_id" = users.org_id FROM users WHERE users.id = "runpod_sessions".user_id;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "monthly_limit_cents" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_invites_org" ON "workspace_invites" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD CONSTRAINT "aws_notebook_connections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD CONSTRAINT "aws_notebook_connections_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD CONSTRAINT "aws_notebook_sessions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD CONSTRAINT "aws_notebook_connection_workspace" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD CONSTRAINT "aws_notebook_session_workspace_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."aws_notebook_connections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD CONSTRAINT "aws_notebook_sessions_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD CONSTRAINT "runpod_connections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD CONSTRAINT "runpod_connections_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD CONSTRAINT "runpod_sessions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_connections" ADD CONSTRAINT "runpod_connection_workspace" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD CONSTRAINT "runpod_session_workspace_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."runpod_connections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD CONSTRAINT "runpod_sessions_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_id_users_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_team_member" ON "jobs" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_account_email" ON "users" USING btree ("email") WHERE "users"."account_id" is null;--> statement-breakpoint
CREATE INDEX "users_workspace_account" ON "users" USING btree ("account_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_org_email" UNIQUE("org_id","email");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_monthly_limit" CHECK ("users"."monthly_limit_cents" >= 0);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role" CHECK ("users"."role" in ('owner', 'admin', 'member', 'viewer'));

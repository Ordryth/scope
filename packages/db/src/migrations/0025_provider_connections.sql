CREATE TABLE "provider_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"name" varchar(100) NOT NULL,
	"account" text NOT NULL,
	"region" text,
	"encrypted_credentials" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_connections_org_provider" UNIQUE("org_id","provider"),
	CONSTRAINT "provider_connections_provider" CHECK ("provider_connections"."provider" in ('lambda', 'gcp', 'azure', 'coreweave', 'vast'))
);
--> statement-breakpoint
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
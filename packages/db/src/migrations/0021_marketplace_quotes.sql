CREATE TABLE "marketplace_quotes" (
	"user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"version" text NOT NULL,
	"quotes" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "marketplace_quote_owner_source" UNIQUE("user_id","source")
);
--> statement-breakpoint
ALTER TABLE "marketplace_quotes" ADD CONSTRAINT "marketplace_quotes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
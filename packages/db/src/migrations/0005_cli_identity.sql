ALTER TABLE "users" ADD CONSTRAINT "users_org_id_id" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_org_slug";--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_active_org_slug" ON "deployments" USING btree ("org_id","slug") WHERE "deployments"."status" <> 'deleted';

ALTER TABLE "jobs" ADD COLUMN "submission_key" varchar(128);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "submission_hash" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_org_submission_key" ON "jobs" USING btree ("org_id","submission_key") WHERE "jobs"."submission_key" is not null;
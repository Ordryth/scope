LOCK TABLE desktop_sessions IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM desktop_sessions WHERE status NOT IN ('stopped','failed')) THEN
    RAISE EXCEPTION 'Stop active legacy desktops and confirm teardown before upgrading';
  END IF;
END $$;
--> statement-breakpoint
DROP TABLE "desktop_gateways";--> statement-breakpoint
DROP INDEX "desktop_by_gateway";--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "next_poll_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "worker_digest" text;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "viewer_digest" text;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD COLUMN "negotiation" jsonb;--> statement-breakpoint
CREATE INDEX "desktop_by_connection" ON "desktop_sessions" USING btree ("connection_id","status");
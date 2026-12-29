CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" varchar(255),
	"key_prefix" varchar(10),
	"key_hash" varchar(255) NOT NULL,
	"scopes" text[],
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"container_image" text NOT NULL,
	"gpu_type" varchar(50),
	"gpu_count" integer DEFAULT 1 NOT NULL,
	"min_workers" integer DEFAULT 0 NOT NULL,
	"max_workers" integer DEFAULT 10 NOT NULL,
	"timeout_seconds" integer DEFAULT 300 NOT NULL,
	"env_vars" jsonb,
	"config" jsonb,
	"status" varchar(20) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "deployments_org_slug" UNIQUE("org_id","slug"),
	CONSTRAINT "deployments_org_id_id" UNIQUE("org_id","id"),
	CONSTRAINT "deployments_gpu_type" CHECK ("deployments"."gpu_type" in ('auto', 'a10g', 'a100', 'h100', 'l4')),
	CONSTRAINT "deployments_status" CHECK ("deployments"."status" in ('active', 'paused', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"plan" varchar(50) DEFAULT 'free' NOT NULL,
	"credits" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "organizations_plan" CHECK ("organizations"."plan" in ('free', 'pro', 'enterprise'))
);
--> statement-breakpoint
CREATE TABLE "outputs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"storage_provider" varchar(50),
	"storage_path" text NOT NULL,
	"content_type" varchar(100),
	"size_bytes" bigint,
	"checksum" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "outputs_storage_provider" CHECK ("outputs"."storage_provider" in ('local', 's3', 'gcs'))
);
--> statement-breakpoint
CREATE TABLE "usage_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"gpu_type" varchar(50),
	"gpu_seconds" integer,
	"cost_usd" numeric(10, 6),
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"email" varchar(255) NOT NULL,
	"name" varchar(255),
	"role" varchar(50) DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_role" CHECK ("users"."role" in ('owner', 'admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "workers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"deployment_id" uuid NOT NULL,
	"provider" varchar(50) NOT NULL,
	"provider_job_id" varchar(255),
	"instance_id" varchar(255),
	"instance_type" varchar(50),
	"gpu_type" varchar(50),
	"region" varchar(50),
	"status" varchar(20) DEFAULT 'provisioning' NOT NULL,
	"ip_address" varchar(50),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	"last_heartbeat" timestamp with time zone,
	"terminated_at" timestamp with time zone,
	CONSTRAINT "workers_org_deployment_id" UNIQUE("org_id","deployment_id","id"),
	CONSTRAINT "workers_provider" CHECK ("workers"."provider" in ('local', 'aws', 'gcp', 'azure', 'k8s')),
	CONSTRAINT "workers_status" CHECK ("workers"."status" in ('provisioning', 'starting', 'ready', 'busy', 'stopping', 'terminated', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "jobs" RENAME COLUMN "state" TO "status";--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "status" TYPE varchar(20)
  USING CASE WHEN "status"::text = 'succeeded' THEN 'completed' ELSE "status"::text END;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "status" SET DEFAULT 'pending';--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "org_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "deployment_id" uuid;--> statement-breakpoint
-- The original jobs table had no ownership or container metadata.
DO $$
DECLARE
  legacy_org uuid;
  legacy_deployment uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM jobs) THEN
    INSERT INTO organizations (name) VALUES ('Pre-tenant jobs') RETURNING id INTO legacy_org;
    INSERT INTO deployments (org_id, name, slug, container_image, status, max_workers)
      VALUES (legacy_org, 'Pre-tenant jobs', 'pre-tenant-jobs', 'legacy.invalid/unassigned', 'paused', 0)
      RETURNING id INTO legacy_deployment;
    UPDATE jobs SET org_id = legacy_org, deployment_id = legacy_deployment;
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "deployment_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_org_id_id" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "worker_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "priority" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "input" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "output" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "output_url" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "error_code" varchar(50);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "max_attempts" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "gpu_type_used" varchar(50);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "gpu_ms" bigint;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cost_usd" numeric(10, 6);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "webhook_url" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "queued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outputs" ADD CONSTRAINT "outputs_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_job_fk" FOREIGN KEY ("org_id","job_id") REFERENCES "public"."jobs"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_deployment_fk" FOREIGN KEY ("org_id","deployment_id") REFERENCES "public"."deployments"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_deployment_fk" FOREIGN KEY ("org_id","deployment_id") REFERENCES "public"."deployments"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_worker_fk" FOREIGN KEY ("org_id","deployment_id","worker_id") REFERENCES "public"."workers"("org_id","deployment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_priority" CHECK ("jobs"."priority" between 1 and 100);--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_status" CHECK ("jobs"."status" in ('pending', 'queued', 'running', 'completed', 'failed', 'cancelled'));--> statement-breakpoint
DROP TYPE "public"."job_state";

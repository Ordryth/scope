ALTER TABLE organizations ADD COLUMN gpu_preferences jsonb;
--> statement-breakpoint
ALTER TABLE cloud_runs ADD COLUMN log_tail text;
--> statement-breakpoint
ALTER TABLE runner_tasks ADD COLUMN log_tail text;

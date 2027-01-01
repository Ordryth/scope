ALTER TABLE "aws_notebook_connections" ADD COLUMN "workstation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "aws_notebook_connections" ADD COLUMN "ssh_key_name" text;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "access_mode" text;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "workstation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "aws_notebook_sessions" ADD COLUMN "ssh_key_name" text;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "access_mode" text;--> statement-breakpoint
ALTER TABLE "runpod_sessions" ADD COLUMN "encrypted_desktop_password" text;
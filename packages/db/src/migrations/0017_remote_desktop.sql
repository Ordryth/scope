CREATE TABLE "desktop_gateways" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"origin" text NOT NULL,
	"token_digest" text NOT NULL,
	"runner_id" uuid,
	"offers" jsonb,
	"seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "desktop_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"template_id" text NOT NULL,
	"provider" text NOT NULL,
	"region" text NOT NULL,
	"instance_type" text NOT NULL,
	"gpu_type" text NOT NULL,
	"cards" integer NOT NULL,
	"hourly_usd" numeric(12, 6) NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"idle_minutes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone,
	"ticket_digest" text,
	"ticket_expires_at" timestamp with time zone,
	CONSTRAINT "desktop_state" CHECK ("desktop_sessions"."status" in ('pending','provisioning','starting','running','stopping','stopped','failed'))
);
--> statement-breakpoint
CREATE TABLE "desktop_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"apps" text[] NOT NULL,
	"min_vram_gb" integer NOT NULL,
	"min_disk_gb" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "desktop_gateways" ADD CONSTRAINT "desktop_gateways_connection_id_cloud_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."cloud_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_template_id_desktop_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."desktop_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_session_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."cloud_connections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_org_id_user_id_users_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_active_user" ON "desktop_sessions" USING btree ("org_id","user_id") WHERE "desktop_sessions"."status" in ('pending','provisioning','starting','running','stopping');--> statement-breakpoint
CREATE INDEX "desktop_by_gateway" ON "desktop_sessions" USING btree ("connection_id","status");
--> statement-breakpoint
INSERT INTO desktop_templates (id,name,description,apps,min_vram_gb,min_disk_gb) VALUES
('base','Base desktop','XFCE workspace with a terminal, browser, code editor and file manager.',ARRAY['XFCE','Chrome','VS Code','Thunar'],8,50),
('ai-art','AI Art Studio','Run image generation workflows with model weights supplied by your administrator.',ARRAY['ComfyUI','AUTOMATIC1111','Fooocus'],12,100),
('3d','3D Creation','Model and render scenes in Blender.',ARRAY['Blender'],8,80),
('ml','ML Development','Develop and run CUDA notebooks in JupyterLab.',ARRAY['PyTorch','JupyterLab','TensorBoard','Firefox'],16,100),
('video','Video Production','Edit and encode video on a GPU workstation.',ARRAY['Kdenlive','FFmpeg','VLC'],8,100);

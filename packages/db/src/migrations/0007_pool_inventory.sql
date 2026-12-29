CREATE TABLE "pool_inventory" (
	"pool_id" text PRIMARY KEY NOT NULL,
	"availability" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);

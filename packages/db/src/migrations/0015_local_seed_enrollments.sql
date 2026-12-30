CREATE TABLE "local_seed_enrollments" (
	"verifier" text PRIMARY KEY NOT NULL,
	"candidate_ids" uuid[] NOT NULL
);

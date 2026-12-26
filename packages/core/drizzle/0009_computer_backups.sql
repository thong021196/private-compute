CREATE TABLE "computer_backups" (
	"machine_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"password" text NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"tidied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);

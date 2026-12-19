ALTER TYPE "public"."job_type" ADD VALUE 'restore_file';--> statement-breakpoint
ALTER TYPE "public"."job_type" ADD VALUE 'restore_vm';--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"org_id" text NOT NULL,
	"slot" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"machines" integer DEFAULT 0 NOT NULL,
	"skipped_for_cap" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "backup_runs_org_id_slot_pk" PRIMARY KEY("org_id","slot")
);
--> statement-breakpoint
CREATE TABLE "billing_alerts" (
	"org_id" text NOT NULL,
	"period" text NOT NULL,
	"threshold" integer NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"estimated_vnd" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "billing_alerts_org_id_period_threshold_pk" PRIMARY KEY("org_id","period","threshold")
);
--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "location" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "error_code" text;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_alerts" ADD CONSTRAINT "billing_alerts_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;
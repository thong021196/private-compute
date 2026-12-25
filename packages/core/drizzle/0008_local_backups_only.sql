-- Virtual computers are backed up on their own server only. Off-site copies, cloud failover, the cloud spending cap
-- and their settings are removed: nothing behind them was ever implemented.
UPDATE "orgs" SET "settings" = jsonb_set("settings" - 'billing', '{backup}', jsonb_build_object('schedule', coalesce("settings"->'backup'->'schedule', '"daily_2300"'::jsonb))) WHERE jsonb_typeof("settings"->'backup') = 'object' OR "settings" ? 'billing';--> statement-breakpoint
UPDATE "backups" SET "status" = 'ok' WHERE "status" = 'verified';--> statement-breakpoint
ALTER TABLE "billing_alerts" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_secrets" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "billing_alerts" CASCADE;--> statement-breakpoint
DROP TABLE "org_secrets" CASCADE;--> statement-breakpoint
ALTER TABLE "machines" ALTER COLUMN "backup_mode" SET DATA TYPE text;--> statement-breakpoint
UPDATE "machines" SET "backup_mode" = 'local' WHERE "backup_mode" = 'cloud';--> statement-breakpoint
ALTER TABLE "machines" ALTER COLUMN "backup_mode" SET DEFAULT 'local'::text;--> statement-breakpoint
DROP TYPE "public"."backup_mode";--> statement-breakpoint
CREATE TYPE "public"."backup_mode" AS ENUM('local', 'none', 'na');--> statement-breakpoint
ALTER TABLE "machines" ALTER COLUMN "backup_mode" SET DEFAULT 'local'::"public"."backup_mode";--> statement-breakpoint
ALTER TABLE "machines" ALTER COLUMN "backup_mode" SET DATA TYPE "public"."backup_mode" USING "backup_mode"::"public"."backup_mode";--> statement-breakpoint
ALTER TABLE "backup_runs" DROP COLUMN "skipped_for_cap";--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "offsite";--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "immutable_until";

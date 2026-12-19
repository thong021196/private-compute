DROP INDEX "hosts_status_seen_idx";--> statement-breakpoint
CREATE INDEX "hosts_status_idx" ON "hosts" USING btree ("status");--> statement-breakpoint
-- Leave free space on each page so heartbeat updates (cpu_pct, disk_used_gb, last_seen_at) are HOT updates.
ALTER TABLE "hosts" SET (fillfactor = 70);

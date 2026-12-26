-- Templates are now what the servers say they have; each server reports its own within a minute of connecting.
-- The list kept so far was typed in or filled with examples, so nothing in it can be matched to a server.
UPDATE "groups" SET "template_id" = NULL;--> statement-breakpoint
UPDATE "machines" SET "template_id" = NULL;--> statement-breakpoint
DELETE FROM "templates";--> statement-breakpoint
CREATE TABLE "host_templates" (
	"host_id" text NOT NULL,
	"template_id" text NOT NULL,
	"source_ref" text NOT NULL,
	CONSTRAINT "host_templates_host_id_source_ref_pk" PRIMARY KEY("host_id","source_ref")
);
--> statement-breakpoint
DROP INDEX "templates_org_idx";--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "gateway_url" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "guest_password" text;--> statement-breakpoint
ALTER TABLE "host_templates" ADD CONSTRAINT "host_templates_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "host_templates" ADD CONSTRAINT "host_templates_template_id_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "host_templates_template_idx" ON "host_templates" USING btree ("template_id");--> statement-breakpoint
CREATE UNIQUE INDEX "templates_org_name_os_idx" ON "templates" USING btree ("org_id","name","os");--> statement-breakpoint
ALTER TABLE "templates" DROP COLUMN "for_agents";--> statement-breakpoint
ALTER TABLE "templates" DROP COLUMN "source_ref";
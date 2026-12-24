ALTER TYPE "public"."platform" ADD VALUE 'pc';--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "kind" text DEFAULT 'server' NOT NULL;--> statement-breakpoint
ALTER TABLE "registration_codes" ADD COLUMN "kind" text DEFAULT 'server' NOT NULL;--> statement-breakpoint
ALTER TABLE "registration_codes" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "registration_codes" ADD COLUMN "machine_id" text;--> statement-breakpoint
ALTER TABLE "registration_codes" ADD CONSTRAINT "registration_codes_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Open desktops must end the moment the right to them ends. The gateway LISTENs on pc_desktop and closes tunnels.
-- Payloads: view:<request id> · user:<org>:<user> · role:<org>:<user> · sid:<session id> · rot:<old sid>:<new sid>
--           · machine:<machine id> · access:<machine id>:<user id> · host:<host id> · org:<org id>
CREATE OR REPLACE FUNCTION pc_desktop_notify() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  CASE TG_ARGV[0]
    WHEN 'view' THEN PERFORM pg_notify('pc_desktop', 'view:' || OLD.id);
    WHEN 'user' THEN PERFORM pg_notify('pc_desktop', 'user:' || OLD.org_id || ':' || OLD.user_id);
    WHEN 'role' THEN PERFORM pg_notify('pc_desktop', 'role:' || OLD.org_id || ':' || OLD.user_id);
    WHEN 'sid' THEN PERFORM pg_notify('pc_desktop', 'sid:' || OLD.id);
    WHEN 'rot' THEN PERFORM pg_notify('pc_desktop', 'rot:' || OLD.id || ':' || NEW.id);
    WHEN 'machine' THEN PERFORM pg_notify('pc_desktop', 'machine:' || OLD.id);
    WHEN 'host' THEN PERFORM pg_notify('pc_desktop', 'host:' || OLD.id);
    WHEN 'org' THEN PERFORM pg_notify('pc_desktop', 'org:' || OLD.id);
  END CASE;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER view_requests_desktop AFTER UPDATE ON view_requests FOR EACH ROW
  WHEN (OLD.status = 'accepted' AND NEW.status <> 'accepted') EXECUTE FUNCTION pc_desktop_notify('view');
--> statement-breakpoint
CREATE TRIGGER memberships_desktop_status AFTER UPDATE ON memberships FOR EACH ROW
  WHEN (OLD.status = 'active' AND NEW.status <> 'active') EXECUTE FUNCTION pc_desktop_notify('user');
--> statement-breakpoint
CREATE TRIGGER memberships_desktop_role AFTER UPDATE ON memberships FOR EACH ROW
  WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION pc_desktop_notify('role');
--> statement-breakpoint
CREATE TRIGGER memberships_desktop_delete AFTER DELETE ON memberships FOR EACH ROW
  EXECUTE FUNCTION pc_desktop_notify('user');
--> statement-breakpoint
CREATE TRIGGER sessions_desktop_delete AFTER DELETE ON sessions FOR EACH ROW
  WHEN (OLD.expires_at > now()) EXECUTE FUNCTION pc_desktop_notify('sid');
--> statement-breakpoint
CREATE TRIGGER sessions_desktop_rotate AFTER UPDATE ON sessions FOR EACH ROW
  WHEN (OLD.id IS DISTINCT FROM NEW.id) EXECUTE FUNCTION pc_desktop_notify('rot');
--> statement-breakpoint
CREATE TRIGGER machines_desktop_owner AFTER UPDATE ON machines FOR EACH ROW
  WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id) EXECUTE FUNCTION pc_desktop_notify('machine');
--> statement-breakpoint
CREATE TRIGGER machines_desktop_delete AFTER DELETE ON machines FOR EACH ROW
  EXECUTE FUNCTION pc_desktop_notify('machine');
--> statement-breakpoint
CREATE TRIGGER hosts_desktop_delete AFTER DELETE ON hosts FOR EACH ROW
  EXECUTE FUNCTION pc_desktop_notify('host');
--> statement-breakpoint
CREATE TRIGGER orgs_desktop_delete AFTER UPDATE ON orgs FOR EACH ROW
  WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION pc_desktop_notify('org');

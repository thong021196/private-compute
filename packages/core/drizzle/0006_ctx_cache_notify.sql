-- Custom SQL migration (performance workstream): cross-process invalidation of the web servers' in-process
-- session → context cache (packages/core/src/lib/ctx-cache.ts). Every change that can alter a request context
-- sends NOTIFY pc_ctx after commit; payload 's:<session id>' | 'u:<user id>' | 'o:<org id>'.
-- Row triggers with WHEN clauses: unrelated updates (memberships.last_seen_at, host heartbeats, …) never call
-- the function, and expired sessions removed by auth.purgeExpired do not notify.
CREATE OR REPLACE FUNCTION pc_ctx_notify() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_TABLE_NAME = 'sessions' THEN
    PERFORM pg_notify('pc_ctx', 's:' || OLD.id);
  ELSIF TG_TABLE_NAME = 'memberships' THEN
    PERFORM pg_notify('pc_ctx', 'u:' || OLD.user_id);
  ELSIF TG_TABLE_NAME = 'users' THEN
    PERFORM pg_notify('pc_ctx', 'u:' || OLD.id);
  ELSIF TG_TABLE_NAME = 'orgs' THEN
    PERFORM pg_notify('pc_ctx', 'o:' || OLD.id);
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS sessions_ctx_update ON sessions;
--> statement-breakpoint
CREATE TRIGGER sessions_ctx_update AFTER UPDATE ON sessions FOR EACH ROW
  WHEN (OLD.id IS DISTINCT FROM NEW.id OR OLD.user_id IS DISTINCT FROM NEW.user_id
        OR OLD.org_id IS DISTINCT FROM NEW.org_id OR OLD.mfa_passed IS DISTINCT FROM NEW.mfa_passed
        OR OLD.rotate_required IS DISTINCT FROM NEW.rotate_required OR NEW.expires_at < OLD.expires_at
        OR OLD.pinned_org_id IS DISTINCT FROM NEW.pinned_org_id)
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS sessions_ctx_delete ON sessions;
--> statement-breakpoint
CREATE TRIGGER sessions_ctx_delete AFTER DELETE ON sessions FOR EACH ROW
  WHEN (OLD.expires_at > now())
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS memberships_ctx_update ON memberships;
--> statement-breakpoint
CREATE TRIGGER memberships_ctx_update AFTER UPDATE ON memberships FOR EACH ROW
  WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status
        OR OLD.org_id IS DISTINCT FROM NEW.org_id OR OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS memberships_ctx_delete ON memberships;
--> statement-breakpoint
CREATE TRIGGER memberships_ctx_delete AFTER DELETE ON memberships FOR EACH ROW
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS users_ctx_update ON users;
--> statement-breakpoint
CREATE TRIGGER users_ctx_update AFTER UPDATE ON users FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.is_operator IS DISTINCT FROM NEW.is_operator)
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS users_ctx_delete ON users;
--> statement-breakpoint
CREATE TRIGGER users_ctx_delete AFTER DELETE ON users FOR EACH ROW
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS orgs_ctx_update ON orgs;
--> statement-breakpoint
CREATE TRIGGER orgs_ctx_update AFTER UPDATE ON orgs FOR EACH ROW
  WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
        OR (OLD.settings -> 'session') IS DISTINCT FROM (NEW.settings -> 'session'))
  EXECUTE FUNCTION pc_ctx_notify();
--> statement-breakpoint
DROP TRIGGER IF EXISTS orgs_ctx_delete ON orgs;
--> statement-breakpoint
CREATE TRIGGER orgs_ctx_delete AFTER DELETE ON orgs FOR EACH ROW
  EXECUTE FUNCTION pc_ctx_notify();

-- Custom SQL migration: the audit log is append-only.
-- UPDATE, DELETE and TRUNCATE on audit_events raise an exception for every role, including the app role.
CREATE OR REPLACE FUNCTION audit_events_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege', HINT = 'Audit events can never be modified or deleted.';
END
$fn$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_reject_change();
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_events_no_truncate ON audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_reject_change();

--> statement-breakpoint
-- pc_semver('2.4.1') → {2,4,1}; used to find hosts running an old host agent.
CREATE OR REPLACE FUNCTION pc_semver(v text) RETURNS int[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT coalesce(array_agg(coalesce(nullif(left(p, 9), '')::int, 0) ORDER BY ord), '{0}')
  FROM unnest(string_to_array(regexp_replace(coalesce(v, ''), '[^0-9.]', '', 'g'), '.')) WITH ORDINALITY AS t(p, ord)
$fn$;

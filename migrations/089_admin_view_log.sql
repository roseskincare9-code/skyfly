-- Super Admin views of a business (its workspace or its page in the Super Admin area): one audit entry per Super
-- Admin sign-in and business (action 'admin.workspace_opened', details.session_ref = a random reference of that
-- sign-in, never the session ID). Additive: no existing row is changed or removed.

-- At most one entry per Super Admin, business and sign-in (older entries have no session_ref and are unaffected).
CREATE UNIQUE INDEX IF NOT EXISTS audit_admin_view_once
  ON audit_log (user_id, business_id, (details->>'session_ref'))
  WHERE action = 'admin.workspace_opened';

-- These entries can only be written for a Super Admin with a sign-in reference, and are never rewritten or
-- deleted, even by a faulty query. Allowed: the account's deletion clearing user_id (ON DELETE SET NULL) and
-- the business's deletion removing its entries (ON DELETE CASCADE).
CREATE OR REPLACE FUNCTION admin_view_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.action = 'admin.workspace_opened' AND (
         NEW.business_id IS NULL OR coalesce(NEW.details->>'session_ref', '') = ''
         OR NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND is_platform_admin)) THEN
      RAISE EXCEPTION 'admin view log refused: only a Super Admin sign-in can record a business view';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.action = 'admin.workspace_opened' OR NEW.action = 'admin.workspace_opened' THEN
      IF NOT (NEW.user_id IS NULL AND OLD.user_id IS NOT NULL
              AND (NEW.id, NEW.business_id, NEW.action, NEW.entity_type, NEW.entity_id, NEW.details, NEW.ip, NEW.created_at)
                  IS NOT DISTINCT FROM (OLD.id, OLD.business_id, OLD.action, OLD.entity_type, OLD.entity_id, OLD.details, OLD.ip, OLD.created_at)) THEN
        RAISE EXCEPTION 'admin view log is append-only';
      END IF;
    END IF;
    RETURN NEW;
  ELSE
    IF OLD.action = 'admin.workspace_opened' AND EXISTS (SELECT 1 FROM businesses WHERE id = OLD.business_id) THEN
      RAISE EXCEPTION 'admin view log is append-only';
    END IF;
    RETURN OLD;
  END IF;
END $$;

DROP TRIGGER IF EXISTS admin_view_log_guard ON audit_log;
CREATE TRIGGER admin_view_log_guard BEFORE INSERT OR UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION admin_view_log_guard();

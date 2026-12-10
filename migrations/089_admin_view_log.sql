-- Super Admin views of a business (its workspace or its page in the Super Admin area): one audit entry per Super
-- Admin sign-in and business (action 'admin.workspace_opened', details.session_ref = a random reference of that
-- sign-in, never the session ID). Additive: no existing row is changed or removed.
-- Not yet applied in production when this was last changed (production's latest migration is 088).

-- At most one entry per Super Admin, business and sign-in (older entries have no session_ref and are unaffected).
CREATE UNIQUE INDEX IF NOT EXISTS audit_admin_view_once
  ON audit_log (user_id, business_id, (details->>'session_ref'))
  WHERE action = 'admin.workspace_opened';

-- Restoring a backup (src/services/backup.js restoreBackup) copies audit entries back exactly as they were,
-- including view entries written before this migration (no session_ref) and views by an account that is no longer
-- a Super Admin. That is the only exception to the insert rule below, and it can only be used:
--   * by the transaction that wrote the mark (txid = txid_current(); transaction ids are never reused, and the mark
--     is removed before that transaction commits), and
--   * in a database that had NO businesses when the mark was written, i.e. a new, empty restore target, never a
--     live database. Updating and deleting view entries stays refused during a restore too.
CREATE TABLE IF NOT EXISTS backup_restore_marks (
  txid BIGINT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION backup_restore_mark_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'restore mark refused: marks cannot be changed';
  END IF;
  IF NEW.txid IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'restore mark refused: a mark is only valid for the transaction that writes it';
  END IF;
  IF EXISTS (SELECT 1 FROM businesses) THEN
    RAISE EXCEPTION 'restore mark refused: the database already has businesses (restore only into a new, empty database)';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS backup_restore_mark_guard ON backup_restore_marks;
CREATE TRIGGER backup_restore_mark_guard BEFORE INSERT OR UPDATE ON backup_restore_marks
  FOR EACH ROW EXECUTE FUNCTION backup_restore_mark_guard();

-- Outside that restore exception, these entries can only be written for a Super Admin with a sign-in reference,
-- and are never rewritten or deleted, even by a faulty query. Allowed: the account's deletion clearing user_id
-- (ON DELETE SET NULL) and the business's deletion removing its entries (ON DELETE CASCADE).
CREATE OR REPLACE FUNCTION admin_view_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.action = 'admin.workspace_opened' AND EXISTS (SELECT 1 FROM backup_restore_marks WHERE txid = txid_current()) THEN
      RETURN NEW; -- a backup restore copying back an existing entry (see above)
    END IF;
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

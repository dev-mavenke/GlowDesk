-- Preserve WhatsApp sends whose provider outcome is ambiguous for reconciliation.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('queued','sending','sent','failed','cancelled','unknown'));
CREATE INDEX IF NOT EXISTS notifications_unknown_whatsapp_idx
  ON notifications(updated_at,id)
  WHERE channel='whatsapp' AND status='unknown';

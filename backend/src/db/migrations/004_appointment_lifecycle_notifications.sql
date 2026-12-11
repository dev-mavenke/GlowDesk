-- Extend appointment lifecycle and prepare an idempotent, tenant-scoped SMS outbox.
ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_status_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
  CHECK (status IN ('pending','confirmed','completed','cancelled','no_show'));
ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS actual_amount_paid_kes INTEGER CHECK (actual_amount_paid_kes IS NULL OR actual_amount_paid_kes >= 0);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS sms_notifications_consent BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE business_settings
  ADD COLUMN IF NOT EXISTS sms_notifications_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sms_reminder_24h_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_reminder_2h_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sms_sender_id TEXT NOT NULL DEFAULT '';

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS notification_type TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE notifications SET status=CASE WHEN status IN ('queued','sending','sent','failed','cancelled') THEN status ELSE 'cancelled' END;
ALTER TABLE notifications ALTER COLUMN status SET NOT NULL;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('queued','sending','sent','failed','cancelled'));
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (notification_type IS NULL OR notification_type IN ('booking_confirmation','reminder_24h','reminder_2h'));
CREATE UNIQUE INDEX IF NOT EXISTS notifications_idempotency_business_idx
  ON notifications(business_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_due_queue_idx
  ON notifications(scheduled_at,id) WHERE channel='sms' AND status='queued';
CREATE INDEX IF NOT EXISTS notifications_appointment_type_idx
  ON notifications(business_id,appointment_id,notification_type);

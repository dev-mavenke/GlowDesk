ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS whatsapp_phone TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_notifications_consent BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS preferred_notification_channel TEXT NOT NULL DEFAULT 'sms';
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_preferred_notification_channel_check;
ALTER TABLE customers ADD CONSTRAINT customers_preferred_notification_channel_check CHECK (preferred_notification_channel IN ('sms','whatsapp'));
ALTER TABLE business_settings
  ADD COLUMN IF NOT EXISTS whatsapp_notifications_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_reminder_24h_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS whatsapp_reminder_2h_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (notification_type IS NULL OR notification_type IN ('booking_confirmation','reminder_24h','reminder_2h','thank_you','appointment_update'));
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS delivery_status TEXT;
CREATE INDEX IF NOT EXISTS notifications_due_whatsapp_idx ON notifications(scheduled_at,id) WHERE channel='whatsapp' AND status='queued';

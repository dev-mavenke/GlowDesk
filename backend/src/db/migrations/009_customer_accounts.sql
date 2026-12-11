-- Customer accounts are separate from salon memberships and never grant workspace access.
CREATE TABLE IF NOT EXISTS customer_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  neon_auth_user_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  sms_notifications_consent BOOLEAN NOT NULL DEFAULT false,
  whatsapp_notifications_consent BOOLEAN NOT NULL DEFAULT false,
  preferred_notification_channel TEXT NOT NULL DEFAULT 'sms'
    CHECK (preferred_notification_channel IN ('sms', 'whatsapp')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customer_account_links (
  customer_account_id UUID NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
  business_id UUID NOT NULL,
  customer_id UUID NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_account_id, business_id, customer_id),
  UNIQUE (business_id, customer_id),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers(id, business_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS customer_account_links_history_idx
  ON customer_account_links (customer_account_id, business_id);

-- Invitations grant only a salon-specific admin or assigned-staff membership.
CREATE TABLE IF NOT EXISTS member_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
  staff_id UUID,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  CHECK ((role = 'staff') = (staff_id IS NOT NULL)),
  FOREIGN KEY (staff_id, business_id) REFERENCES staff(id, business_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS member_invitations_open_idx
  ON member_invitations (business_id, lower(email), expires_at)
  WHERE accepted_at IS NULL;

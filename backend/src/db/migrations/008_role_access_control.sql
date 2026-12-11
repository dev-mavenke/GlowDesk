-- Link a login membership to an independently managed staff profile.
CREATE TABLE IF NOT EXISTS member_staff_assignments (
  business_id UUID NOT NULL,
  user_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  PRIMARY KEY (business_id, user_id),
  UNIQUE (business_id, staff_id),
  FOREIGN KEY (business_id, user_id)
    REFERENCES business_members(business_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id, business_id)
    REFERENCES staff(id, business_id) ON DELETE CASCADE
);

-- Owners may delegate notification preference changes to admins. Default deny.
ALTER TABLE business_settings
  ADD COLUMN IF NOT EXISTS admin_can_manage_notifications BOOLEAN NOT NULL DEFAULT false;

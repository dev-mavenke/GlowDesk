-- Reduce salon access roles to OWNER and STAFF. Existing ADMIN memberships are
-- retained as STAFF, never promoted to OWNER, and receive an assigned staff
-- profile so the existing login remains usable under the restricted role.
ALTER TABLE business_members DROP CONSTRAINT IF EXISTS business_members_role_check;

DO $$
DECLARE
  legacy_admin RECORD;
  assigned_staff_id UUID;
BEGIN
  FOR legacy_admin IN
    SELECT bm.business_id, bm.user_id, u.name
    FROM business_members bm JOIN users u ON u.id = bm.user_id
    WHERE bm.role = 'admin'
      AND NOT EXISTS (
        SELECT 1 FROM member_staff_assignments msa
        WHERE msa.business_id = bm.business_id AND msa.user_id = bm.user_id
      )
  LOOP
    INSERT INTO staff (business_id, name, role)
    VALUES (legacy_admin.business_id, COALESCE(NULLIF(legacy_admin.name, ''), 'Staff member'), 'Staff')
    RETURNING id INTO assigned_staff_id;
    UPDATE business_members SET role = 'staff'
      WHERE business_id = legacy_admin.business_id AND user_id = legacy_admin.user_id;
    INSERT INTO member_staff_assignments (business_id, user_id, staff_id)
      VALUES (legacy_admin.business_id, legacy_admin.user_id, assigned_staff_id);
  END LOOP;
END $$;

ALTER TABLE business_members
  ADD CONSTRAINT business_members_role_check CHECK (role IN ('owner', 'staff'));

CREATE UNIQUE INDEX IF NOT EXISTS business_members_one_owner_per_user_idx
  ON business_members (user_id) WHERE role = 'owner';

ALTER TABLE business_settings DROP COLUMN IF EXISTS admin_can_manage_notifications;

-- Retain any historical ADMIN invitations as revoked records; they can never
-- be accepted after this migration and are not returned by the application.
ALTER TABLE member_invitations ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE member_invitations DROP CONSTRAINT IF EXISTS member_invitations_role_check;
ALTER TABLE member_invitations DROP CONSTRAINT IF EXISTS member_invitations_check;
UPDATE member_invitations SET revoked_at = now() WHERE role = 'admin' AND revoked_at IS NULL;
UPDATE member_invitations SET role = 'revoked' WHERE role = 'admin';
ALTER TABLE member_invitations
  ADD CONSTRAINT member_invitations_role_check CHECK (role IN ('revoked', 'staff')),
  ADD CONSTRAINT member_invitations_assignment_check CHECK (
    (role = 'staff' AND staff_id IS NOT NULL) OR
    (role = 'revoked' AND staff_id IS NULL AND revoked_at IS NOT NULL)
  );

DROP INDEX IF EXISTS member_invitations_open_idx;
CREATE INDEX member_invitations_open_idx
  ON member_invitations (business_id, lower(email), expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

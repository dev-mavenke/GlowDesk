-- Support the API's tenant-scoped joins and keep FK cascades from scanning whole tables.
CREATE INDEX IF NOT EXISTS business_members_user_idx ON business_members(user_id, business_id);
CREATE INDEX IF NOT EXISTS staff_business_idx ON staff(business_id);
CREATE INDEX IF NOT EXISTS services_business_idx ON services(business_id);
CREATE INDEX IF NOT EXISTS staff_services_service_business_idx ON staff_services(service_id, business_id);
CREATE INDEX IF NOT EXISTS staff_services_business_idx ON staff_services(business_id);
CREATE INDEX IF NOT EXISTS staff_schedules_lookup_idx ON staff_schedules(business_id, staff_id, weekday);
CREATE INDEX IF NOT EXISTS staff_breaks_lookup_idx ON staff_breaks(business_id, staff_id, weekday);
CREATE UNIQUE INDEX IF NOT EXISTS staff_schedules_one_per_day_idx ON staff_schedules(business_id, staff_id, weekday);
CREATE INDEX IF NOT EXISTS appointments_customer_business_idx ON appointments(customer_id, business_id);
CREATE INDEX IF NOT EXISTS appointments_staff_business_idx ON appointments(staff_id, business_id);
CREATE INDEX IF NOT EXISTS appointments_service_business_idx ON appointments(service_id, business_id);
CREATE INDEX IF NOT EXISTS appointments_business_staff_start_idx ON appointments(business_id, staff_id, starts_at) WHERE status IN ('pending', 'confirmed');
CREATE INDEX IF NOT EXISTS appointments_business_created_idx ON appointments(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_appointment_business_idx ON payments(appointment_id, business_id);
CREATE INDEX IF NOT EXISTS payments_business_idx ON payments(business_id);
CREATE INDEX IF NOT EXISTS notifications_appointment_business_idx ON notifications(appointment_id, business_id);
CREATE INDEX IF NOT EXISTS notifications_business_idx ON notifications(business_id);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS audit_logs_business_created_idx ON audit_logs(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_user_idx ON audit_logs(user_id);

-- The API already takes a per-salon/staff advisory lock. This constraint also protects
-- against accidental overlapping writes from other database clients.
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'appointments_staff_no_overlap'
      AND conrelid = 'appointments'::regclass
  ) THEN
    ALTER TABLE appointments
      ADD CONSTRAINT appointments_staff_no_overlap
      EXCLUDE USING gist (
        business_id WITH =,
        staff_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
      ) WHERE (status IN ('pending', 'confirmed'));
  END IF;
END $$;

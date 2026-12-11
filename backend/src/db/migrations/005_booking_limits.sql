-- Store configurable booking limits in the existing tenant settings document.
UPDATE business_settings
SET booking_rules = jsonb_set(
  jsonb_set(COALESCE(booking_rules, '{}'::jsonb), '{maxAdvanceDays}', COALESCE(booking_rules->'maxAdvanceDays', '30'::jsonb), true),
  '{minNoticeHours}', COALESCE(booking_rules->'minNoticeHours', '2'::jsonb), true)
WHERE booking_rules IS NULL OR NOT (booking_rules ? 'maxAdvanceDays') OR NOT (booking_rules ? 'minNoticeHours');

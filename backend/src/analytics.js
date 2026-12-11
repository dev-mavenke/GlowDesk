export const ANALYTICS_PERIODS = Object.freeze({ '7d': 7, '30d': 30, '12m': 12 });

export function normalizeAnalyticsPeriod(value) {
  return Object.hasOwn(ANALYTICS_PERIODS, value) ? value : '7d';
}

export const dashboardAnalyticsSql = `
WITH business_scope AS (
  SELECT id, timezone, (now() AT TIME ZONE timezone)::date AS local_today
  FROM businesses
  WHERE id = $1
), date_bounds AS (
  SELECT id, timezone, local_today,
    CASE WHEN $2 = '12m'
      THEN (date_trunc('month', local_today::timestamp) - interval '11 months')::date
      WHEN $2 = '30d' THEN local_today - 29
      ELSE local_today - 6
    END AS start_day,
    local_today AS end_day
  FROM business_scope
), days AS (
  SELECT b.*, series.day::date AS day
  FROM date_bounds b
  CROSS JOIN LATERAL generate_series(
    b.start_day::timestamp,
    CASE WHEN $2 = '12m' THEN date_trunc('month', b.end_day::timestamp) ELSE b.end_day::timestamp END,
    CASE WHEN $2 = '12m' THEN interval '1 month' ELSE interval '1 day' END
  ) AS series(day)
), appointment_daily AS (
  SELECT CASE WHEN $2 = '12m' THEN date_trunc('month', a.starts_at AT TIME ZONE b.timezone)::date
    ELSE (a.starts_at AT TIME ZONE b.timezone)::date END AS day,
    count(*) FILTER (WHERE a.status = 'confirmed')::int AS confirmed,
    count(*) FILTER (WHERE a.status = 'completed')::int AS completed,
    count(*) FILTER (WHERE a.status = 'cancelled')::int AS cancelled,
    count(*) FILTER (WHERE a.status = 'no_show')::int AS no_show
  FROM appointments a
  JOIN business_scope b ON b.id = a.business_id
  JOIN date_bounds r ON r.id = a.business_id
  WHERE (a.starts_at AT TIME ZONE b.timezone)::date BETWEEN r.start_day AND r.end_day
  GROUP BY 1
), revenue_daily AS (
  SELECT CASE WHEN $2 = '12m' THEN date_trunc('month', COALESCE(a.completed_at, a.updated_at) AT TIME ZONE b.timezone)::date
    ELSE (COALESCE(a.completed_at, a.updated_at) AT TIME ZONE b.timezone)::date END AS day,
    sum(COALESCE(a.actual_amount_paid_kes, s.price_kes))::bigint AS revenue
  FROM appointments a
  JOIN business_scope b ON b.id = a.business_id
  JOIN date_bounds r ON r.id = a.business_id
  JOIN services s ON s.id = a.service_id AND s.business_id = a.business_id
  WHERE a.business_id = b.id AND a.status = 'completed'
    AND (COALESCE(a.completed_at, a.updated_at) AT TIME ZONE b.timezone)::date BETWEEN r.start_day AND r.end_day
  GROUP BY 1
), popular_services AS (
  SELECT s.id, s.name, count(*)::int AS bookings,
    sum(COALESCE(a.actual_amount_paid_kes, s.price_kes))::bigint AS revenue
  FROM appointments a
  JOIN business_scope b ON b.id = a.business_id
  JOIN date_bounds r ON r.id = a.business_id
  JOIN services s ON s.id = a.service_id AND s.business_id = a.business_id
  WHERE a.business_id = b.id AND a.status = 'completed'
    AND (COALESCE(a.completed_at, a.updated_at) AT TIME ZONE b.timezone)::date BETWEEN r.start_day AND r.end_day
  GROUP BY s.id, s.name
)
SELECT
  (SELECT start_day FROM date_bounds) AS start_day,
  (SELECT end_day FROM date_bounds) AS end_day,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'date', d.day,
    'revenue', COALESCE(rd.revenue, 0),
    'confirmed', COALESCE(ad.confirmed, 0),
    'completed', COALESCE(ad.completed, 0),
    'cancelled', COALESCE(ad.cancelled, 0),
    'no_show', COALESCE(ad.no_show, 0)
  ) ORDER BY d.day) FROM days d
    LEFT JOIN appointment_daily ad ON ad.day = d.day
    LEFT JOIN revenue_daily rd ON rd.day = d.day), '[]'::jsonb) AS days,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'bookings', bookings, 'revenue', revenue)
    ORDER BY bookings DESC, revenue DESC, name ASC) FROM popular_services), '[]'::jsonb) AS popular_services
`;

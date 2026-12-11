import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardAnalyticsSql, normalizeAnalyticsPeriod } from '../src/analytics.js';

test('analytics period accepts supported ranges and defaults safely', () => {
  assert.equal(normalizeAnalyticsPeriod('7d'), '7d');
  assert.equal(normalizeAnalyticsPeriod('30d'), '30d');
  assert.equal(normalizeAnalyticsPeriod('12m'), '12m');
  assert.equal(normalizeAnalyticsPeriod('all'), '7d');
});

test('analytics aggregation is tenant-scoped, timezone-aware and counts realized revenue only', () => {
  assert.match(dashboardAnalyticsSql, /WHERE id = \$1/);
  assert.match(dashboardAnalyticsSql, /JOIN business_scope b ON b\.id = a\.business_id/);
  assert.match(dashboardAnalyticsSql, /AT TIME ZONE b\.timezone/);
  assert.match(dashboardAnalyticsSql, /a\.status = 'completed'/);
  assert.match(dashboardAnalyticsSql, /COALESCE\(a\.actual_amount_paid_kes, s\.price_kes\)/);
  assert.match(dashboardAnalyticsSql, /GROUP BY s\.id, s\.name/);
  assert.doesNotMatch(dashboardAnalyticsSql, /status\s+IN\s*\('pending'\s*,\s*'completed'/i);
});

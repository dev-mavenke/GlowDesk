import test from 'node:test';
import assert from 'node:assert/strict';
import { api, asNairobiTimestamp, dateNairobi, initials, kes } from '../src/api.js';
import { notificationStatus } from '../src/notificationStatus.js';

test('dateNairobi returns a calendar date in the Nairobi timezone', () => {
  assert.equal(dateNairobi(new Date('2026-01-01T22:30:00.000Z')), '2026-01-02');
});

test('booking time conversion uses Africa/Nairobi offset', () => {
  assert.equal(asNairobiTimestamp('2026-05-12', '09:30'), '2026-05-12T06:30:00.000Z');
});

test('customer initials use at most two name parts', () => {
  assert.equal(initials('Amara Wanjiku Kamau'), 'AW');
});

test('KES amounts use Kenyan shilling currency formatting', () => {
  assert.match(kes(4500), /4,500/);
  assert.match(kes(4500), /KSh/);
});

test('notification history distinguishes provider acceptance from handset delivery', () => {
  assert.equal(notificationStatus({ channel: 'whatsapp', status: 'sent', delivery_status: null }).label, 'Accepted by WhatsApp provider');
  assert.equal(notificationStatus({ channel: 'sms', status: 'sent', delivery_status: null }).label, 'Accepted by SMS provider');
  assert.equal(notificationStatus({ channel: 'whatsapp', status: 'sent', delivery_status: 'delivered' }).label, 'Delivered');
  assert.equal(notificationStatus({ channel: 'whatsapp', status: 'sent', delivery_status: 'read' }).label, 'Read');
  assert.match(notificationStatus({ channel: 'whatsapp', status: 'unknown' }).detail, /Reconcile with the provider before retrying/);
});

test('public booking requests omit salon login credentials and workspace headers', async () => {
  const priorFetch = globalThis.fetch;
  const priorStorage = globalThis.localStorage;
  let requestHeaders;
  globalThis.localStorage = { getItem: key => key === 'glowdesk_token' ? 'private-session-token' : 'private-workspace-id' };
  globalThis.fetch = async (_url, options) => { requestHeaders = new Headers(options.headers); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    await api('/public/glow-beauty-studio');
    assert.equal(requestHeaders.has('authorization'), false);
    assert.equal(requestHeaders.has('x-glowdesk-business-id'), false);
  } finally {
    globalThis.fetch = priorFetch;
    globalThis.localStorage = priorStorage;
  }
});

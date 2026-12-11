import test from 'node:test';
import assert from 'node:assert/strict';
import { createNeonAccount, isVerifiedNeonUser, readPasswordResetToken, requestPasswordReset, resendVerification, safeAuthError, submitPasswordReset, validatePasswordReset, verifyEmailCode } from '../src/authFlows.js';

function fakeClient(responses = {}) {
  const calls = [];
  const call = name => async values => { calls.push({ name, values }); const result = responses[name] ?? { data: { success: true }, error: null }; if (result instanceof Error) throw result; return result; };
  return { calls, signUp: { email: call('signUp.email') }, sendVerificationEmail: call('sendVerificationEmail'), emailOtp: { verifyEmail: call('emailOtp.verifyEmail') }, requestPasswordReset: call('requestPasswordReset'), resetPassword: call('resetPassword') };
}

test('registration uses Neon Auth signup and its configured verification email flow', async () => {
  const client = fakeClient({ 'signUp.email': { data: { user: { id: 'neon-user', email: 'owner@example.test', emailVerified: false } }, error: null } });
  const user = await createNeonAccount(client, { name: 'Owner', email: 'owner@example.test', password: 'LongEnoughPassword1' }, 'http://localhost:5173/verify-email');
  assert.equal(user.emailVerified, false);
  assert.deepEqual(client.calls[0], { name: 'signUp.email', values: { name: 'Owner', email: 'owner@example.test', password: 'LongEnoughPassword1', callbackURL: 'http://localhost:5173/verify-email' } });
});

test('resends email verification through the Neon Auth provider', async () => {
  const client = fakeClient();
  await resendVerification(client, 'owner@example.test', 'http://localhost:5173/verify-email');
  assert.deepEqual(client.calls[0], { name: 'sendVerificationEmail', values: { email: 'owner@example.test', callbackURL: 'http://localhost:5173/verify-email' } });
});

test('valid and invalid email verification codes are handled from Neon Auth results', async () => {
  const client = fakeClient();
  const data = await verifyEmailCode(client, 'owner@example.test', '123456');
  assert.equal(data.success, true);
  const invalid = fakeClient({ 'emailOtp.verifyEmail': { error: { message: 'Invalid OTP' } } });
  await assert.rejects(verifyEmailCode(invalid, 'owner@example.test', '000000'), /Invalid OTP/);
});

test('forgot password request uses a generic provider response for unknown addresses', async () => {
  const client = fakeClient({ requestPasswordReset: { data: { status: true }, error: null } });
  const data = await requestPasswordReset(client, 'unknown@example.test', 'http://localhost:5173/reset-password');
  assert.deepEqual(data, { status: true });
  assert.deepEqual(client.calls[0], { name: 'requestPasswordReset', values: { email: 'unknown@example.test', redirectTo: 'http://localhost:5173/reset-password' } });
});

test('password reset validates match, length, and callback token and accepts provider success', async () => {
  assert.match(validatePasswordReset('short', 'short', 'token'), /10 characters/);
  assert.match(validatePasswordReset('LongEnoughPassword1', 'DifferentPassword1', 'token'), /do not match/);
  assert.match(validatePasswordReset('LongEnoughPassword1', 'LongEnoughPassword1', ''), /invalid or expired/);
  assert.equal(validatePasswordReset('LongEnoughPassword1', 'LongEnoughPassword1', 'provider-token'), '');
  const client = fakeClient();
  assert.equal((await submitPasswordReset(client, 'provider-token', 'LongEnoughPassword1')).success, true);
  assert.deepEqual(client.calls[0], { name: 'resetPassword', values: { token: 'provider-token', newPassword: 'LongEnoughPassword1' } });
});

test('expired or already-used reset tokens remain provider errors and verification is strict', async () => {
  const client = fakeClient({ resetPassword: { error: { message: 'Token expired or already used' } } });
  await assert.rejects(submitPasswordReset(client, 'expired-token', 'LongEnoughPassword1'), /expired/);
  assert.equal(isVerifiedNeonUser({ emailVerified: true }), true);
  assert.equal(isVerifiedNeonUser({ emailVerified: false }), false);
  assert.equal(isVerifiedNeonUser({}), false);
});

test('reset callback reads a provider token without persisting it', () => {
  assert.equal(readPasswordResetToken('?token=one-time-token'), 'one-time-token');
  assert.equal(readPasswordResetToken('', '#token=hash-token'), 'hash-token');
  assert.equal(readPasswordResetToken('?other=value'), '');
});

test('provider callback errors are mapped without displaying callback token material', () => {
  assert.match(safeAuthError({ message: 'expired token secret-value' }, 'fallback'), /invalid, expired/);
  assert.doesNotMatch(safeAuthError({ message: 'expired token secret-value' }, 'fallback'), /secret-value/);
  assert.match(safeAuthError({ message: 'too many requests' }, 'fallback'), /wait a little/);
});

export const authCallbackUrl = (path, origin = window.location.origin) => `${origin}${path}`;

function providerError(error, fallback) {
  if (!error) return;
  throw new Error(error.message || fallback);
}

export async function createNeonAccount(authClient, values, callbackURL) {
  const result = await authClient.signUp.email({ name: values.name, email: values.email, password: values.password, callbackURL });
  providerError(result.error, 'Could not create your account.');
  return result.data?.user || null;
}

export function validatePasswordReset(password, confirmation, token) {
  if (password.length < 10) return 'Use at least 10 characters for your password.';
  if (password !== confirmation) return 'The passwords do not match.';
  if (!token) return 'This reset link is invalid or expired. Request a new one to continue.';
  return '';
}

export const isVerifiedNeonUser = user => user?.emailVerified === true;

export async function resendVerification(authClient, email, callbackURL) {
  const result = await authClient.sendVerificationEmail({ email, callbackURL });
  providerError(result.error, 'Could not send a verification email.');
  return result.data;
}

export async function verifyEmailCode(authClient, email, otp) {
  const result = await authClient.emailOtp.verifyEmail({ email, otp });
  providerError(result.error, 'Could not verify this email address.');
  return result.data;
}

export async function requestPasswordReset(authClient, email, redirectTo) {
  const result = await authClient.requestPasswordReset({ email, redirectTo });
  providerError(result.error, 'Could not request a password reset.');
  return result.data;
}

export async function submitPasswordReset(authClient, token, newPassword) {
  const result = await authClient.resetPassword({ token, newPassword });
  providerError(result.error, 'Could not reset the password.');
  return result.data;
}

export function readPasswordResetToken(search = '', hash = '') {
  const params = new URLSearchParams(search);
  const hashParams = new URLSearchParams(hash.replace(/^#/, ''));
  return params.get('token') || hashParams.get('token') || '';
}

export function safeAuthError(error, fallback) {
  const message = String(error?.message || '').toLowerCase();
  if (/expired|invalid.*(token|code)|token.*invalid|used|already.*(used|verified)|otp/.test(message)) {
    return 'This link or code is invalid, expired, or has already been used. Request a new email and try again.';
  }
  if (/rate|too many|limit/.test(message)) return 'Please wait a little before requesting another email.';
  return fallback;
}

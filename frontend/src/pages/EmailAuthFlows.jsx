import React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowLeft, CheckCircle2, Eye, EyeOff, KeyRound, LockKeyhole, Mail, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { authClient } from '../neon-auth';
import { useAuth } from '../auth';
import { api, json } from '../api';
import { authCallbackUrl, readPasswordResetToken, requestPasswordReset, resendVerification, safeAuthError, submitPasswordReset, validatePasswordReset, verifyEmailCode } from '../authFlows';

function AuthFrame({ eyebrow, title, children }) {
  return <div className="auth-page"><div className="auth-art"><Link className="brand auth-brand" to="/login"><span className="brand-mark"><Sparkles size={19}/></span><span>glowdesk<small>STUDIO MANAGEMENT</small></span></Link><div className="art-copy"><span className="eyebrow">YOUR STUDIO, IN HARMONY</span><h1>Make space for<br/><em>beautiful work.</em></h1><p>Appointments, people and the small details that make your salon yours.</p></div><div className="art-footer">Thoughtfully made for the way you work.</div></div><section className="auth-panel"><div className="auth-card"><span className="eyebrow">{eyebrow}</span><h2>{title}</h2>{children}<p className="auth-footnote">Your salon data stays private to your business.</p></div></section></div>;
}

function ErrorMessage({ children }) { return children ? <div className="form-error" role="alert"><AlertCircle size={15}/>{children}</div> : null; }

export function EmailVerificationPage() {
  const location = useLocation();
  const { verificationPending, clearVerificationPending } = useAuth();
  const [returnPath] = React.useState(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('returnTo') === 'customer') return '/customer';
    if (params.get('returnTo') === 'invitation' && params.get('invite')) return `/accept-invite?token=${encodeURIComponent(params.get('invite'))}`;
    if (location.state?.returnTo === 'customer') return '/customer';
    if (location.state?.returnTo === 'invitation' && location.state?.invite) return `/accept-invite?token=${encodeURIComponent(location.state.invite)}`;
    return '/login';
  });
  const initialEmail = verificationPending?.email || location.state?.email || '';
  const [email, setEmail] = React.useState(initialEmail);
  const [code, setCode] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [cooldown, setCooldown] = React.useState(0);
  const [error, setError] = React.useState('');
  const [success, setSuccess] = React.useState('');
  const [verified, setVerified] = React.useState(false);

  React.useLayoutEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const providerError = params.get('error') || params.get('error_description');
    window.history.replaceState({}, document.title, window.location.pathname);
    if (providerError) setError(safeAuthError({ message: providerError }, 'We could not verify this email. Request a fresh verification email and try again.'));
    if (!authClient) return;
    authClient.getSession().then(result => {
      if (result.data?.user?.emailVerified === true) {
        setVerified(true);
        clearVerificationPending?.();
      }
    }).catch(() => {});
  }, []);
  React.useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = window.setTimeout(() => setCooldown(value => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const verify = async event => {
    event.preventDefault(); setBusy(true); setError(''); setSuccess('');
    try {
      await verifyEmailCode(authClient, email.trim(), code.trim());
      await authClient.signOut().catch(() => {});
      setVerified(true); clearVerificationPending?.(); setSuccess('Your email is verified. Sign in to continue to your salon setup.');
    } catch (err) { setError(safeAuthError(err, 'We could not verify that code. Check it and try again.')); }
    finally { setBusy(false); }
  };
  const resend = async () => {
    setBusy(true); setError(''); setSuccess('');
    try {
      await api('/auth/verification-resend-limit', json('POST', { email: email.trim() }));
      const callback = returnPath === '/customer' ? '/verify-email?returnTo=customer' : returnPath.startsWith('/accept-invite?') ? `/verify-email?returnTo=invitation&invite=${encodeURIComponent(new URLSearchParams(returnPath.split('?')[1]).get('token'))}` : '/verify-email';
      await resendVerification(authClient, email.trim(), authCallbackUrl(callback));
      setSuccess('If this email can receive a verification message, a new one has been sent.'); setCooldown(60);
    } catch (err) { setError(safeAuthError(err, 'We could not request another verification email. Please try again later.')); }
    finally { setBusy(false); }
  };

  return <AuthFrame eyebrow="EMAIL VERIFICATION" title={verified ? 'Email verified' : 'Check your inbox'}>
    {verified ? <div className="auth-flow-state"><CheckCircle2 size={30}/><p>{success || (returnPath === '/customer' ? 'Your email is verified. Sign in to continue to your customer account.' : 'Your email is verified. Sign in to continue to your salon setup.')}</p><Link className="primary auth-submit auth-flow-link" to={returnPath}>{returnPath === '/customer' ? 'Continue to customer account' : returnPath.startsWith('/accept-invite') ? 'Continue to invitation' : 'Continue to sign in'} <ArrowLeft className="flip-icon" size={16}/></Link></div> : <>
      <p className="auth-intro">We sent a verification email to {email ? <strong>{email}</strong> : 'your email address'}. Enter the code if the email contains one, or follow its verification link. Codes and links expire after 15 minutes.</p>
      <form onSubmit={verify} className="form-stack" noValidate>
        {!email && <label>Email address<span className="auth-input-wrap"><Mail size={16}/><input type="email" autoComplete="email" aria-label="Email address" value={email} onChange={e => setEmail(e.target.value)} required/></span></label>}
        <label>Verification code<span className="auth-input-wrap"><ShieldCheck size={16}/><input autoComplete="one-time-code" inputMode="numeric" name="verification-code" value={code} onChange={e => setCode(e.target.value)} required aria-label="Verification code"/></span></label>
        <ErrorMessage>{error}</ErrorMessage>{success && <div className="auth-flow-success" role="status"><CheckCircle2 size={15}/>{success}</div>}
        <button className="primary auth-submit" disabled={busy || !email || !code}>{busy ? 'Verifying…' : 'Verify email'}<ShieldCheck size={16}/></button>
      </form>
      <div className="auth-flow-actions"><button type="button" className="quiet-button" onClick={resend} disabled={busy || cooldown > 0 || !email}><RefreshCw size={15}/>{cooldown ? `Resend in ${cooldown}s` : 'Resend verification email'}</button><Link to="/login"><ArrowLeft size={14}/> Back to sign in</Link></div>
    </>}
  </AuthFrame>;
}

export function ForgotPasswordPage() {
  const [email, setEmail] = React.useState(''); const [busy, setBusy] = React.useState(false); const [sent, setSent] = React.useState(false); const [error, setError] = React.useState('');
  const submit = async event => {
    event.preventDefault(); setBusy(true); setError('');
    try { await requestPasswordReset(authClient, email.trim(), authCallbackUrl('/reset-password')); setSent(true); }
    catch { setError('We could not process that request right now. Please try again.'); }
    finally { setBusy(false); }
  };
  return <AuthFrame eyebrow="ACCOUNT RECOVERY" title={sent ? 'Check your inbox' : 'Forgot your password?'}>
    {sent ? <div className="auth-flow-state"><Mail size={29}/><p>If an account exists for that email, we’ll send a password reset link shortly.</p><Link className="primary auth-submit auth-flow-link" to="/login"><ArrowLeft size={16}/> Return to sign in</Link></div> : <>
      <p className="auth-intro">Enter your account email and we’ll send a link to reset your password.</p>
      <form onSubmit={submit} className="form-stack" noValidate><label>Email address<span className="auth-input-wrap"><Mail size={16}/><input type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@salon.com" required aria-label="Email address"/></span></label><ErrorMessage>{error}</ErrorMessage><button className="primary auth-submit" disabled={busy || !email.includes('@')}>{busy ? 'Sending…' : 'Send reset link'}<KeyRound size={16}/></button></form>
      <p className="auth-switch"><Link to="/login"><ArrowLeft size={14}/> Back to sign in</Link></p>
    </>}
  </AuthFrame>;
}

export function ResetPasswordPage() {
  const navigate = useNavigate();
  const [token, setToken] = React.useState(() => readPasswordResetToken(window.location.search, window.location.hash));
  const [password, setPassword] = React.useState(''); const [confirm, setConfirm] = React.useState(''); const [visible, setVisible] = React.useState(false);
  const [busy, setBusy] = React.useState(false); const [done, setDone] = React.useState(false); const [error, setError] = React.useState(() => token ? '' : 'This reset link is missing or expired. Request a new one to continue.');
  React.useLayoutEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const providerError = params.get('error') || params.get('error_description');
    if (providerError) setError(safeAuthError({ message: providerError }, 'This reset link is invalid or expired. Request a new one to continue.'));
    if (window.location.search || window.location.hash) window.history.replaceState({}, document.title, window.location.pathname);
  }, []);
  const submit = async event => {
    event.preventDefault(); setError('');
    const validationError = validatePasswordReset(password, confirm, token);
    if (validationError) return setError(validationError);
    setBusy(true);
    try { await submitPasswordReset(authClient, token, password); setToken(''); setDone(true); setPassword(''); setConfirm(''); }
    catch (err) { setToken(''); setError(safeAuthError(err, 'This reset link is invalid, expired, or has already been used. Request a new one to continue.')); }
    finally { setBusy(false); }
  };
  React.useEffect(() => { if (done) { const timer = window.setTimeout(() => navigate('/login?passwordReset=1', { replace: true }), 3000); return () => window.clearTimeout(timer); } }, [done, navigate]);
  return <AuthFrame eyebrow="ACCOUNT RECOVERY" title={done ? 'Password updated' : 'Choose a new password'}>
    {done ? <div className="auth-flow-state"><CheckCircle2 size={30}/><p>Your password has been changed. You can now sign in with your new password.</p><Link className="primary auth-submit auth-flow-link" to="/login">Continue to sign in<ArrowLeft className="flip-icon" size={16}/></Link></div> : <>
      <p className="auth-intro">Use at least 10 characters. Your reset link is valid for one hour.</p>
      <form onSubmit={submit} className="form-stack" noValidate>
        <label>New password<span className="auth-input-wrap"><LockKeyhole size={16}/><input autoComplete="new-password" type={visible ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} required aria-label="New password"/><button type="button" className="password-toggle auth-flow-toggle" onClick={() => setVisible(x => !x)} aria-label={visible ? 'Hide password' : 'Show password'}>{visible ? <EyeOff size={17}/> : <Eye size={17}/>}</button></span></label>
        <label>Confirm new password<span className="auth-input-wrap"><LockKeyhole size={16}/><input autoComplete="new-password" type={visible ? 'text' : 'password'} value={confirm} onChange={e => setConfirm(e.target.value)} required aria-label="Confirm new password"/></span></label>
        <ErrorMessage>{error}</ErrorMessage><button className="primary auth-submit" disabled={busy || !token}>{busy ? 'Updating…' : 'Update password'}<KeyRound size={16}/></button>
      </form><p className="auth-switch"><Link to="/forgot-password"><ArrowLeft size={14}/> Request a new reset link</Link></p>
    </>}
  </AuthFrame>;
}

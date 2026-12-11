import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CheckCircle2, Eye, EyeOff, LockKeyhole, Mail, Sparkles } from 'lucide-react';
import { authClient } from '../neon-auth';
import { api, json } from '../api';
import { authCallbackUrl, createNeonAccount, isVerifiedNeonUser } from '../authFlows';

export default function AcceptInvitation() {
  const navigate = useNavigate();
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const [mode, setMode] = React.useState('signin');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [name, setName] = React.useState('');
  const [visible, setVisible] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  async function finishAcceptance() {
    await api('/auth/accept-invitation', json('POST', { token }));
    window.location.replace('/');
  }

  React.useEffect(() => {
    let active = true;
    if (!token || !authClient) return undefined;
    authClient.getSession().then(async result => {
      if (!active || !result.data?.session || !isVerifiedNeonUser(result.data?.user)) return;
      try { await finishAcceptance(); } catch (e) { if (active) setError(e.message); }
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  async function submit(event) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try {
      if (!token) throw new Error('This invitation link is missing its token. Ask the salon owner for a new link.');
      if (!authClient) throw new Error('Neon Auth is not configured for this site.');
      if (mode === 'register') {
        if (password.length < 10) throw new Error('Use at least 10 characters for your password.');
        const created = await createNeonAccount(authClient, { name: name.trim(), email: email.trim(), password }, authCallbackUrl(`/verify-email?returnTo=invitation&invite=${encodeURIComponent(token)}`));
        if (!isVerifiedNeonUser(created)) {
          await authClient.signOut().catch(() => {});
          setNotice('Account created. Verify your email, then return to this invitation link and sign in.');
          return;
        }
        await finishAcceptance();
      } else {
        const result = await authClient.signIn.email({ email: email.trim(), password });
        if (result.error) throw new Error(result.error.message || 'Email or password is incorrect.');
        const session = await authClient.getSession();
        if (!isVerifiedNeonUser(session.data?.user)) {
          await authClient.signOut().catch(() => {});
          setNotice('Verify your email before accepting this invitation.');
          navigate('/verify-email', { state: { email: email.trim(), returnTo: 'invitation', invite: token } });
          return;
        }
        await finishAcceptance();
      }
    } catch (e) { setError(e.message || 'We could not accept this invitation.'); }
    finally { setBusy(false); }
  }

  return <div className="auth-page"><div className="auth-art"><Link className="brand auth-brand" to="/login"><span className="brand-mark"><Sparkles size={19}/></span><span>glowdesk<small>STUDIO MANAGEMENT</small></span></Link><div className="art-copy"><span className="eyebrow">JOIN THE TEAM</span><h1>Your work,<br/><em>in good hands.</em></h1><p>Accept a salon invitation to access your assigned GlowDesk workspace.</p></div><div className="art-footer">Your invitation does not create a salon workspace.</div></div><section className="auth-panel"><div className="auth-card"><span className="eyebrow">SALON INVITATION</span><h2>{mode === 'register' ? 'Create your login' : 'Accept your invitation'}</h2><p className="auth-intro">Sign in with the email address this invitation was sent to. New team members can create an account here without creating a salon.</p>
      {!token && <div className="form-error" role="alert">This invitation link is missing or invalid.</div>}
      {notice && <div className="auth-flow-success" role="status"><CheckCircle2 size={15}/>{notice}</div>}
      <form className="form-stack" onSubmit={submit} noValidate>{mode === 'register' && <label>Your name<input autoComplete="name" value={name} onChange={e => setName(e.target.value)} required minLength={2}/></label>}
        <label>Email address<span className="auth-input-wrap"><Mail size={16}/><input type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} onBlur={e => setEmail(e.target.value.trim().toLowerCase())} required aria-label="Email address"/></span></label>
        <label>Password<span className="auth-input-wrap"><LockKeyhole size={16}/><input type={visible ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={e => setPassword(e.target.value)} required aria-label="Password"/><button type="button" className="password-toggle" onClick={() => setVisible(v => !v)} aria-label={visible ? 'Hide password' : 'Show password'}>{visible ? <EyeOff size={17}/> : <Eye size={17}/>}</button></span></label>
        {error && <div className="form-error" role="alert">{error}</div>}<button className="primary auth-submit" disabled={busy || !token}>{busy ? 'Please wait…' : mode === 'register' ? 'Create account and accept' : 'Sign in and accept'}<ArrowRight size={16}/></button>
      </form><p className="auth-switch">{mode === 'register' ? 'Already have an account?' : 'New to GlowDesk?'} <button type="button" className="text-button" onClick={() => { setMode(mode === 'register' ? 'signin' : 'register'); setError(''); }}>{mode === 'register' ? 'Sign in' : 'Create an account'}</button></p><p className="auth-switch"><Link to="/login"><ArrowLeft size={14}/> Back to sign in</Link></p>
    </div></section></div>;
}

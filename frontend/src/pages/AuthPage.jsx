import React from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { Sparkles, ArrowRight, Eye, EyeOff, Mail, LockKeyhole } from 'lucide-react';
import { useAuth } from '../auth';

export default function AuthPage({ mode = 'login' }) {
  const isRegister = mode === 'register'; const { user, login, register, workspaceSetup, finishWorkspaceSetup, logout } = useAuth(); const navigate = useNavigate();
  const setupOnly = Boolean(workspaceSetup);
  const [values, setValues] = React.useState({ name: '', businessName: '', email: '', password: '' }); const [error, setError] = React.useState(''); const [busy, setBusy] = React.useState(false); const [showPassword, setShowPassword] = React.useState(false);
  if (user) return <Navigate to="/" replace/>;
  const update = e => setValues(v => ({ ...v, [e.target.name]: e.target.value }));
  const submit = async e => {
    e.preventDefault(); setError('');
    if (setupOnly && !values.businessName.trim()) return setError('Enter your salon name to finish setup.');
    if (!setupOnly && !values.email.includes('@')) return setError('Enter a valid email address.');
    if (!setupOnly && values.password.length < (isRegister ? 10 : 1)) return setError(isRegister ? 'Use at least 10 characters for your password.' : 'Enter your password.');
    if (isRegister && !setupOnly && (!values.name.trim() || !values.businessName.trim())) return setError('Add your name and salon name.');
    setBusy(true);
    try {
      if (setupOnly) await finishWorkspaceSetup({ name: workspaceSetup.name, businessName: values.businessName });
      else {
        const result = await (isRegister ? register(values) : login(values));
        if (result?.needsVerification) { navigate('/verify-email', { replace: true, state: { email: values.email } }); return; }
        if (result?.needsWorkspace) return;
      }
      navigate('/', { replace: true });
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return <div className="auth-page"><div className="auth-art"><Link className="brand auth-brand" to="/"><span className="brand-mark"><Sparkles size={19}/></span><span>glowdesk<small>STUDIO MANAGEMENT</small></span></Link><div className="art-copy"><span className="eyebrow">YOUR STUDIO, IN HARMONY</span><h1>Make space for<br/><em>beautiful work.</em></h1><p>Appointments, people and the small details that make your salon yours.</p></div><div className="art-footer">Thoughtfully made for the way you work.</div></div>
    <section className="auth-panel"><div className="auth-card"><span className="eyebrow">{setupOnly ? 'ONE LAST STEP' : isRegister ? 'A NEW CHAPTER' : 'WELCOME BACK'}</span><h2>{setupOnly ? 'Finish your salon setup' : isRegister ? 'Create your studio' : 'Sign in to GlowDesk'}</h2><p className="auth-intro">{setupOnly ? `Your Salon account${workspaceSetup.email ? ` (${workspaceSetup.email})` : ''} is ready. Add your salon name to continue.` : isRegister ? 'Set up your salon workspace in a few moments.' : 'Your day is waiting right where you left it.'}</p>
      <form onSubmit={submit} className="form-stack" noValidate>{setupOnly ? <label>Salon name<input autoComplete="organization" name="businessName" value={values.businessName} onChange={update} placeholder="e.g. Glow Beauty Studio" required/></label> : isRegister && <><label>Your name<input autoComplete="name" name="name" value={values.name} onChange={update} placeholder="e.g. Amara Wanjiku" required/></label><label>Salon name<input autoComplete="organization" name="businessName" value={values.businessName} onChange={update} placeholder="e.g. Glow Beauty Studio" required/></label></>}
        {!setupOnly && <><label>Email address<span className="auth-input-wrap"><Mail size={16}/><input autoComplete="email" type="email" name="email" value={values.email} onChange={update} placeholder="you@salon.com" required aria-label="Email address"/></span></label>
        <label>Password<span className="password-wrap auth-input-wrap"><LockKeyhole size={16}/><input autoComplete={isRegister ? 'new-password' : 'current-password'} type={showPassword ? 'text' : 'password'} name="password" value={values.password} onChange={update} placeholder={isRegister ? 'At least 10 characters' : 'Your password'} required aria-label="Password"/><button type="button" className="password-toggle" onClick={() => setShowPassword(s => !s)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={17}/> : <Eye size={17}/>}</button></span>{!isRegister && <Link className="forgot-password-link" to="/forgot-password">Forgot password?</Link>}</label></>}
        {error && <div className="form-error" role="alert">{error}</div>}<button className="primary auth-submit" disabled={busy}>{busy ? 'Please wait…' : setupOnly ? 'Finish workspace setup' : isRegister ? 'Create salon account' : 'Sign in'}<ArrowRight size={16}/></button>
      </form>{setupOnly ? <p className="auth-switch"><button type="button" className="text-button" onClick={logout}>Sign out and use a different account</button></p> : <p className="auth-switch">{isRegister ? 'Already have an account?' : 'New to GlowDesk?'} <Link to={isRegister ? '/login' : '/register'}>{isRegister ? 'Sign in' : 'Create an account'}</Link></p>}<p className="auth-footnote">Your salon data stays private to your business.</p>
    </div></section></div>;
}

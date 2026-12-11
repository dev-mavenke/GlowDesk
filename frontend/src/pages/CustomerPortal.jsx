import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, CalendarDays, CheckCircle2, Eye, EyeOff, KeyRound, LockKeyhole, LogOut, Mail, RefreshCw, Save, Sparkles, UserRound } from 'lucide-react';
import { authClient } from '../neon-auth';
import { api, dateLabel, dateNairobi, json, asNairobiTimestamp } from '../api';
import { authCallbackUrl, createNeonAccount, isVerifiedNeonUser } from '../authFlows';
import { Empty, Loading } from '../components/States';

const dateTimeParts = value => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
  return { date, time };
};

export default function CustomerPortal() {
  const navigate = useNavigate();
  const [mode, setMode] = React.useState('signin');
  const [sessionChecked, setSessionChecked] = React.useState(false);
  const [account, setAccount] = React.useState(null);
  const [appointments, setAppointments] = React.useState([]);
  const [values, setValues] = React.useState({ name: '', email: '', password: '', phone: '' });
  const [showPassword, setShowPassword] = React.useState(false);
  const [profile, setProfile] = React.useState(null);
  const [claim, setClaim] = React.useState({ salonSlug: '', reference: '' });
  const [editing, setEditing] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  async function loadAccount() {
    const [me, history] = await Promise.all([api('/customer/me'), api('/customer/appointments')]);
    setAccount(me.account); setProfile({ name: me.account.name || '', phone: me.account.phone || '', smsNotificationsConsent: me.account.sms_notifications_consent, whatsappNotificationsConsent: me.account.whatsapp_notifications_consent, preferredNotificationChannel: me.account.preferred_notification_channel });
    setAppointments(history.appointments);
    setValues(current => ({ ...current, email: me.account.email || '' }));
    setSessionChecked(true); setLoading(false);
  }

  React.useEffect(() => {
    let active = true;
    async function restore() {
      if (!authClient) { setLoading(false); setSessionChecked(true); setError('Neon Auth is not configured for this site.'); return; }
      try {
        const session = await authClient.getSession();
        if (!active) return;
        if (session.data?.session && isVerifiedNeonUser(session.data?.user)) await loadAccount();
        else { setSessionChecked(true); setLoading(false); }
      } catch { if (active) { setSessionChecked(true); setLoading(false); } }
    }
    restore();
    return () => { active = false; };
  }, []);

  async function authenticate(event) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try {
      if (!authClient) throw new Error('Neon Auth is not configured for this site.');
      if (mode === 'register') {
        if (values.password.length < 10) throw new Error('Use at least 10 characters for your password.');
        const created = await createNeonAccount(authClient, { name: values.name.trim(), email: values.email.trim().toLowerCase(), password: values.password }, authCallbackUrl('/verify-email?returnTo=customer'));
        if (!isVerifiedNeonUser(created)) {
          await authClient.signOut().catch(() => {});
          setNotice('Account created. Verify your email, then sign in here. No salon workspace was created.');
          setMode('signin'); return;
        }
      } else {
        const result = await authClient.signIn.email({ email: values.email.trim(), password: values.password });
        if (result.error) throw new Error(result.error.message || 'Email or password is incorrect.');
      }
      const session = await authClient.getSession();
      if (!isVerifiedNeonUser(session.data?.user)) {
        await authClient.signOut().catch(() => {});
        navigate('/verify-email', { state: { email: values.email.trim(), returnTo: 'customer' } }); return;
      }
      await loadAccount();
    } catch (e) { setError(e.message || 'Could not sign in. Please try again.'); }
    finally { setBusy(false); }
  }

  async function saveProfile(event) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try { const data = await api('/customer/me', json('PATCH', profile)); setAccount(data.account); setNotice('Profile and notification preferences saved.'); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function claimHistory(event) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try { const result = await api('/customer/claim-booking', json('POST', claim)); setNotice(result.message); setClaim({ salonSlug: '', reference: '' }); const history = await api('/customer/appointments'); setAppointments(history.appointments); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function cancel(appointment) {
    setBusy(true); setError(''); setNotice('');
    try { await api(`/customer/appointments/${appointment.id}/status`, json('PATCH', { status: 'cancelled' })); await loadAccount(); setNotice('Appointment cancelled.'); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function reschedule(event, appointment) {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try { const when = editing[appointment.id]; await api(`/customer/appointments/${appointment.id}`, json('PATCH', { startsAt: asNairobiTimestamp(when.date, when.time) })); setEditing(null); await loadAccount(); setNotice('Appointment rescheduled.'); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function logout() { await authClient?.signOut().catch(() => {}); setAccount(null); setAppointments([]); setLoading(false); setMode('signin'); setNotice('You have signed out.'); }

  if (loading) return <Loading label="Opening your customer account"/>;
  if (!account) return <div className="auth-page"><div className="auth-art"><Link className="brand auth-brand" to="/login"><span className="brand-mark"><Sparkles size={19}/></span><span>glowdesk<small>CUSTOMER ACCOUNT</small></span></Link><div className="art-copy"><span className="eyebrow">YOUR APPOINTMENTS, TOGETHER</span><h1>Every visit,<br/><em>in one place.</em></h1><p>Booking stays open to everyone. A customer account is optional.</p></div><div className="art-footer">Guest booking is always available.</div></div><section className="auth-panel"><div className="auth-card"><span className="eyebrow">CUSTOMER ACCOUNT</span><h2>{mode === 'register' ? 'Create your account' : 'Sign in to your bookings'}</h2><p className="auth-intro">Use a verified email to view linked bookings, manage your profile and update contact preferences.</p>{notice && <div className="auth-flow-success" role="status"><CheckCircle2 size={15}/>{notice}</div>}{error && <div className="form-error" role="alert">{error}</div>}
      <form onSubmit={authenticate} className="form-stack" noValidate>{mode === 'register' && <label>Your name<input autoComplete="name" value={values.name} onChange={e => setValues({ ...values, name: e.target.value })} required minLength={2}/></label>}<label>Email address<span className="auth-input-wrap"><Mail size={16}/><input autoComplete="email" type="email" value={values.email} onChange={e => setValues({ ...values, email: e.target.value })} required aria-label="Email address"/></span></label><label>Password<span className="auth-input-wrap"><LockKeyhole size={16}/><input autoComplete={mode === 'register' ? 'new-password' : 'current-password'} type={showPassword ? 'text' : 'password'} value={values.password} onChange={e => setValues({ ...values, password: e.target.value })} required aria-label="Password"/><button type="button" className="password-toggle" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={17}/> : <Eye size={17}/>}</button></span></label><button className="primary auth-submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'register' ? 'Create customer account' : 'Sign in'}<ArrowRight size={16}/></button></form>
      <p className="auth-switch">{mode === 'register' ? 'Already registered?' : 'New customer?'} <button className="text-button" type="button" onClick={() => { setMode(mode === 'register' ? 'signin' : 'register'); setError(''); }}>{mode === 'register' ? 'Sign in' : 'Create an optional account'}</button></p><p className="auth-switch"><Link to="/login"><ArrowLeft size={14}/> Salon team sign in</Link></p><p className="auth-footnote">This customer account does not create salon access.</p></div></section></div>;

  return <div className="customer-portal"><header className="customer-portal-header"><Link className="brand" to="/customer"><span className="brand-mark"><Sparkles size={18}/></span><span>glowdesk<small>CUSTOMER ACCOUNT</small></span></Link><button className="quiet-button" onClick={logout}><LogOut size={15}/> Sign out</button></header><main className="customer-portal-main"><div className="page-heading"><div><p className="eyebrow">YOUR GLOWDESK</p><h1>My appointments</h1><p>Manage bookings that you have linked to this verified account.</p></div></div>
    {error && <div className="form-error" role="alert">{error}</div>}{notice && <div className="auth-flow-success" role="status"><CheckCircle2 size={15}/>{notice}</div>}
    <section className="customer-portal-card"><div className="settings-card-title"><UserRound size={18}/><div><b>My profile</b><small>Email is verified and cannot be changed here.</small></div></div><form className="form-stack" onSubmit={saveProfile}><label>Email address<input type="email" value={account.email} readOnly/></label><div className="form-two"><label>Name<input value={profile.name} onChange={e => setProfile({ ...profile, name: e.target.value })} required minLength={2}/></label><label>Phone<input type="tel" value={profile.phone} onChange={e => setProfile({ ...profile, phone: e.target.value })} placeholder="+254 7xx xxx xxx"/></label></div><fieldset className="notification-consents"><legend>My notification preferences</legend><label className="sms-consent"><input type="checkbox" checked={profile.smsNotificationsConsent} onChange={e => setProfile({ ...profile, smsNotificationsConsent: e.target.checked })}/><span>Allow appointment SMS when the salon supports it.</span></label><label className="sms-consent"><input type="checkbox" checked={profile.whatsappNotificationsConsent} onChange={e => setProfile({ ...profile, whatsappNotificationsConsent: e.target.checked })}/><span>Allow appointment WhatsApp updates when the salon supports them.</span></label><label>Preferred channel<select value={profile.preferredNotificationChannel} onChange={e => setProfile({ ...profile, preferredNotificationChannel: e.target.value })}><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select></label><small>Consent is stored separately per channel. Salon-level preferences and provider setup still apply.</small></fieldset><button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save profile'}<Save size={15}/></button></form></section>
    <section className="customer-portal-card"><div className="settings-card-title"><KeyRound size={18}/><div><b>Link a guest booking</b><small>We require your verified account email, salon URL slug and booking reference. Phone number alone never grants access.</small></div></div><form className="form-stack" onSubmit={claimHistory}><div className="form-two"><label>Salon URL slug<input value={claim.salonSlug} onChange={e => setClaim({ ...claim, salonSlug: e.target.value.trim() })} placeholder="glow-beauty-studio-…" required/></label><label>Booking reference<input autoCapitalize="characters" value={claim.reference} onChange={e => setClaim({ ...claim, reference: e.target.value.toUpperCase() })} required/></label></div><button className="secondary" disabled={busy}>Verify and link booking</button></form></section>
    <section className="customer-portal-card"><div className="settings-card-title"><CalendarDays size={18}/><div><b>Booking history</b><small>Only bookings you verified and linked are shown here.</small></div></div>{appointments.length ? <div className="customer-appointment-list">{appointments.map(appointment => { const parts = dateTimeParts(appointment.starts_at); return <article className="customer-appointment" key={appointment.id}><div><p className="eyebrow">{appointment.business}</p><h3>{appointment.service}</h3><p>{dateLabel(appointment.starts_at)} · {appointment.staff}</p><small>Reference {appointment.reference} · {appointment.status.replace('_', ' ')}</small></div><div className="customer-appointment-actions"><Link className="text-button" to={`/book/${appointment.business_slug}`}>Book again</Link>{['pending', 'confirmed'].includes(appointment.status) && <><button type="button" className="quiet-button" disabled={busy} onClick={() => { const parts = dateTimeParts(appointment.starts_at); setEditing({ ...editing, [appointment.id]: parts }); }}>Reschedule</button><button type="button" className="quiet-button" disabled={busy} onClick={() => cancel(appointment)}>Cancel</button></>}</div>{editing?.[appointment.id] && <form className="customer-reschedule" onSubmit={e => reschedule(e, appointment)}><label>Date<input type="date" min={dateNairobi()} value={editing[appointment.id].date} onChange={e => setEditing({ ...editing, [appointment.id]: { ...editing[appointment.id], date: e.target.value } })} required/></label><label>Time in Africa/Nairobi<input type="time" step="900" value={editing[appointment.id].time} onChange={e => setEditing({ ...editing, [appointment.id]: { ...editing[appointment.id], time: e.target.value } })} required/></label><button className="primary" disabled={busy}>Request reschedule <RefreshCw size={14}/></button><button type="button" className="quiet-button" onClick={() => setEditing(null)}>Close</button></form>}</article>; })}</div> : <Empty title="No linked bookings yet" detail="Book as a guest without an account, then link that booking here using its reference and your verified email."/>}</section>
    <p className="customer-portal-back"><Link to="/login"><ArrowLeft size={14}/> Salon team sign in</Link></p></main></div>;
}

import React from 'react';
import { BellRing, Check } from 'lucide-react';
import { api, json } from '../api';
import { useAuth } from '../auth';
import { ErrorState, Loading } from '../components/States';

export default function Settings() {
  const { user } = useAuth();
  const owner = user?.role === 'owner';
  const [settings, setSettings] = React.useState(null);
  const [configured, setConfigured] = React.useState(false);
  const [maxAdvanceDays, setMaxAdvanceDays] = React.useState(30);
  const [bookingSaved, setBookingSaved] = React.useState(false);
  const [whatsapp, setWhatsapp] = React.useState(null);
  const [whatsappConfigured, setWhatsappConfigured] = React.useState(false);
  const [whatsappSaved, setWhatsappSaved] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [saved, setSaved] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const calls = [api('/settings/notifications'), api('/settings/whatsapp')];
      if (owner) calls.push(api('/settings/booking'));
      const result = await Promise.all(calls);
      const [data, wa, booking] = result;
      setSettings({ smsNotificationsEnabled: data.settings.sms_notifications_enabled, reminder24hEnabled: data.settings.sms_reminder_24h_enabled, reminder2hEnabled: data.settings.sms_reminder_2h_enabled, senderId: data.settings.sms_sender_id || '' });
      setConfigured(data.providerConfigured);
      setWhatsapp({ enabled: wa.settings.whatsapp_notifications_enabled, reminder24hEnabled: wa.settings.whatsapp_reminder_24h_enabled, reminder2hEnabled: wa.settings.whatsapp_reminder_2h_enabled });
      setWhatsappConfigured(wa.providerConfigured);
      if (booking) setMaxAdvanceDays(booking.settings.max_advance_days);
      setError('');
    } catch (e) { setError(e.message); }
  }, [owner]);
  React.useEffect(() => { load(); }, [load]);

  async function save(event) { event.preventDefault(); setBusy(true); setError(''); setSaved(false); try { const result = await api('/settings/notifications', json('PUT', settings)); setConfigured(result.providerConfigured); setSaved(true); } catch (e) { setError(e.message); } finally { setBusy(false); } }
  async function saveBooking(event) { event.preventDefault(); setBusy(true); setError(''); setBookingSaved(false); try { const result = await api('/settings/booking', json('PUT', { maxAdvanceDays: Number(maxAdvanceDays) })); setMaxAdvanceDays(result.settings.max_advance_days); setBookingSaved(true); } catch (e) { setError(e.message); } finally { setBusy(false); } }
  async function saveWhatsapp(event) { event.preventDefault(); setBusy(true); setError(''); setWhatsappSaved(false); try { const result = await api('/settings/whatsapp', json('PUT', whatsapp)); setWhatsappConfigured(result.providerConfigured); setWhatsappSaved(true); } catch (e) { setError(e.message); } finally { setBusy(false); } }
  if (!settings && !error) return <Loading label="Loading salon settings"/>;
  if (!settings && error) return <ErrorState error={error} retry={load}/>;
  const toggle = (key, label, description) => <label className="setting-toggle"><span><b>{label}</b><small>{description}</small></span><input type="checkbox" checked={settings[key]} onChange={e => setSettings({ ...settings, [key]: e.target.checked })}/></label>;

  return <section className="settings-page">
    <header className="page-heading"><div><p className="eyebrow">SALON PREFERENCES</p><h1>{owner ? 'Notifications & booking' : 'Notification settings'}</h1><p>Control appointment updates for customers who gave consent.</p></div></header>
    {owner && <form className="settings-card" onSubmit={saveBooking}><div className="settings-card-title"><BellRing size={18}/><div><b>Booking date limits</b><small>Past times are unavailable. Customers need at least 2 hours’ notice.</small></div></div><label className="settings-sender">Maximum advance booking window<select value={maxAdvanceDays} onChange={e => setMaxAdvanceDays(Number(e.target.value))}>{[7,14,30,60,90].map(days => <option key={days} value={days}>{days} days</option>)}</select><small>Existing appointments outside this window remain unchanged.</small></label>{error && <div className="form-error" role="alert">{error}</div>}<div className="settings-save-row"><button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save booking limits'}</button>{bookingSaved && <span className="settings-saved"><Check size={15}/> Saved</span>}</div></form>}
    {whatsapp && <form className="settings-card" onSubmit={saveWhatsapp}><div className="settings-card-title"><BellRing size={18}/><div><b>WhatsApp appointment updates</b><small>{whatsappConfigured ? 'WhatsApp provider configured.' : 'WhatsApp server credentials or template IDs are missing; no WhatsApp delivery will be reported.'}</small></div></div><label className="setting-toggle"><span><b>Enable WhatsApp</b><small>Only send to customers who separately consented and chose WhatsApp.</small></span><input type="checkbox" checked={whatsapp.enabled} onChange={e => setWhatsapp({ ...whatsapp, enabled: e.target.checked })}/></label><label className="setting-toggle"><span><b>24 hour reminder</b></span><input type="checkbox" checked={whatsapp.reminder24hEnabled} onChange={e => setWhatsapp({ ...whatsapp, reminder24hEnabled: e.target.checked })}/></label><label className="setting-toggle"><span><b>2 hour reminder</b></span><input type="checkbox" checked={whatsapp.reminder2hEnabled} onChange={e => setWhatsapp({ ...whatsapp, reminder2hEnabled: e.target.checked })}/></label>{error && <div className="form-error" role="alert">{error}</div>}<div className="settings-save-row"><button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save WhatsApp settings'}</button>{whatsappSaved && <span className="settings-saved"><Check size={15}/> Saved</span>}</div></form>}
    <form className="settings-card" onSubmit={save}><div className="settings-card-title"><BellRing size={18}/><div><b>Appointment SMS</b><small>{configured ? 'SMS provider is configured on this server.' : 'SMS provider credentials are not configured; messages will stay queued.'}</small></div></div>{toggle('smsNotificationsEnabled', 'Enable SMS notifications', 'Send booking confirmations and enabled reminders to customers who opted in.')}{toggle('reminder24hEnabled', '24 hour reminder', 'Queue one service reminder a day before the appointment.')}{toggle('reminder2hEnabled', '2 hour reminder', 'Optionally queue a reminder two hours before the appointment.')}<label className="settings-sender">Sender ID <span className="optional">Optional</span><input maxLength={30} value={settings.senderId} onChange={e => setSettings({ ...settings, senderId: e.target.value })} placeholder="Configured server sender"/><small>Provider-specific sender IDs must be registered with your SMS provider.</small></label>{error && <div className="form-error" role="alert">{error}</div>}<div className="settings-save-row"><button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save notification settings'}</button>{saved && <span className="settings-saved"><Check size={15}/> Saved</span>}</div></form>
  </section>;
}

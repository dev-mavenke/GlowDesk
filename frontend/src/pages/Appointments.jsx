import React from 'react';
import { api, json, dateNairobi, dateLabel, kes } from '../api';
import { useAuth } from '../auth';
import { CalendarDays, Check, X, RefreshCw, Clock3, UserRound, Scissors, Plus, ChevronDown } from 'lucide-react';
import { Loading, ErrorState, Empty } from '../components/States';
import Modal from '../components/Modal';
import NewAppointmentModal from '../components/NewAppointmentModal';
import { notificationStatus } from '../notificationStatus';

const views = [
  ['all', 'All appointments'],
  ['today', 'Today'],
  ['upcoming', 'Upcoming'],
  ['past', 'Past'],
];
const statuses = [
  ['', 'All statuses'],
  ['pending', 'Pending'],
  ['confirmed', 'Confirmed'],
  ['completed', 'Completed'],
  ['cancelled', 'Cancelled'],
  ['no_show', 'No-show'],
];

export default function Appointments() {
  const { user } = useAuth();
  const isStaff = user?.role === 'staff';
  const [view, setView] = React.useState('upcoming');
  const [status, setStatus] = React.useState('');
  const [staffId, setStaffId] = React.useState('');
  const [from, setFrom] = React.useState('');
  const [to, setTo] = React.useState('');
  const [staff, setStaff] = React.useState([]);
  const [ownSchedule, setOwnSchedule] = React.useState([]);
  const [ownScheduleError, setOwnScheduleError] = React.useState('');
  const [items, setItems] = React.useState([]);
  const [cursor, setCursor] = React.useState(null);
  const [hasMore, setHasMore] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState('');
  const [loadMoreError, setLoadMoreError] = React.useState('');
  const [staffError, setStaffError] = React.useState('');
  const [selected, setSelected] = React.useState(null);
  const [details, setDetails] = React.useState(null);
  const [notificationHistory, setNotificationHistory] = React.useState([]);
  const [actualPaid, setActualPaid] = React.useState('');
  const [reschedule, setReschedule] = React.useState(false);
  const [newDate, setNewDate] = React.useState(dateNairobi());
  const [moveSlots, setMoveSlots] = React.useState([]);
  const [loadingSlots, setLoadingSlots] = React.useState(false);
  const [moveSlot, setMoveSlot] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [busyAppointment, setBusyAppointment] = React.useState(null);
  const [message, setMessage] = React.useState('');
  const [successMessage, setSuccessMessage] = React.useState('');
  const [creating, setCreating] = React.useState(false);

  React.useEffect(() => {
    if (isStaff) {
      let active = true;
      api('/staff/me/schedule').then(data => active && setOwnSchedule(data.schedule))
        .catch(err => active && setOwnScheduleError(err.message));
      return () => { active = false; };
    }
    let active = true;
    api('/staff').then(data => active && setStaff(data.staff.filter(member => member.active)))
      .catch(err => active && setStaffError(err.message));
    return () => { active = false; };
  }, [isStaff]);

  const load = React.useCallback(async (pageCursor = null, append = false) => {
    if (append) { setLoadingMore(true); setLoadMoreError(''); } else { setLoading(true); setError(''); setLoadMoreError(''); }
    const params = new URLSearchParams({ view, limit: '50' });
    if (status) params.set('status', status);
    if (staffId) params.set('staffId', staffId);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (pageCursor) params.set('cursor', pageCursor);
    try {
      const data = await api(`/appointments?${params.toString()}`);
      setItems(current => append ? [...current, ...data.appointments] : data.appointments);
      setCursor(data.nextCursor);
      setHasMore(data.hasMore);
    } catch (err) { if (append) setLoadMoreError(err.message); else setError(err.message); }
    finally { if (append) setLoadingMore(false); else setLoading(false); }
  }, [view, status, staffId, from, to]);

  React.useEffect(() => { load(); }, [load]);
  React.useEffect(() => { const back = event => { if (event.state?.glowdeskModal !== 'appointment') { setSelected(null); setDetails(null); setReschedule(false); } }; window.addEventListener('popstate',back); return () => window.removeEventListener('popstate',back); }, []);

  async function open(appointment) {
    if (!selected && window.history.state?.glowdeskModal !== 'appointment') window.history.pushState({ ...(window.history.state||{}), glowdeskModal:'appointment' },'');
    setSelected(appointment); setDetails(null); setMessage(''); setNotificationHistory([]);
    try { const data = await api(`/appointments/${appointment.id}`); const notifications = isStaff ? { notifications: [] } : await api(`/appointments/${appointment.id}/notifications`); setDetails(data.appointment); setNotificationHistory(notifications.notifications); setActualPaid(data.appointment.actual_amount_paid_kes ?? ''); }
    catch (err) { setMessage(err.message); }
  }
  function closeDetails(){if(window.history.state?.glowdeskModal==='appointment')window.history.back();else{setSelected(null);setDetails(null);setReschedule(false);}}

  React.useEffect(() => {
    if (!reschedule || !details) return;
    let active = true;
    setLoadingSlots(true); setMoveSlot(null); setMessage('');
    api(`/public/${encodeURIComponent(user.business_slug)}/availability?date=${newDate}&serviceId=${details.service_id}&staffId=${details.staff_id}`)
      .then(data => active && setMoveSlots(data.slots))
      .catch(err => active && setMessage(err.message))
      .finally(() => active && setLoadingSlots(false));
    return () => { active = false; };
  }, [reschedule, newDate, details, user.business_slug]);

  async function updateStatus(appointment, nextStatus, refreshDetails = false, actualAmountPaidKes) {
    if (nextStatus === 'cancelled' && !window.confirm('Cancel this booking? Any queued reminders will be cancelled.')) return;
    setBusy(true); setBusyAppointment(appointment.id); setMessage(''); setSuccessMessage('');
    try {
      await api(`/appointments/${appointment.id}/status`, json('PATCH', { status: nextStatus, ...(actualAmountPaidKes !== undefined && actualAmountPaidKes !== null ? { actualAmountPaidKes } : {}) }));
      await load();
      if (refreshDetails) await open(appointment);
      setSuccessMessage(`Appointment marked ${nextStatus.replaceAll('_', ' ')}.`);
    } catch (err) { if (refreshDetails) setMessage(err.message); else setError(err.message); }
    finally { setBusy(false); setBusyAppointment(null); }
  }

  async function saveTime(event) {
    event.preventDefault(); if (!moveSlot) return;
    setBusy(true); setMessage('');
    try {
      await api(`/appointments/${selected.id}`, json('PATCH', { startsAt: new Date(moveSlot.starts_at).toISOString() }));
      setReschedule(false); await load(); await open(selected); setSuccessMessage('Appointment rescheduled. Pending reminders were updated.');
    } catch (err) { setMessage(err.message); }
    finally { setBusy(false); }
  }

  const pendingCount = items.filter(item => item.status === 'pending').length;
  const viewTitle = views.find(([key]) => key === view)?.[1] || 'Appointments';

  return <>
    <div className="page-heading">
      <div><p className="eyebrow">YOUR SALON, IN SYNC</p><h1>Appointments</h1><p>Review every booking, from new requests to completed visits.</p></div>
      {!isStaff && <button className="primary" onClick={() => setCreating(true)}><Plus size={16}/> New appointment</button>}
    </div>
    {successMessage && <div className="form-success" role="status">{successMessage}</div>}
    {isStaff && <div className="table-card"><div className="table-toolbar"><div><b>Your weekly hours</b><small>Schedule times are shown in Africa/Nairobi.</small></div></div><div className="schedule-summary">{ownScheduleError ? <div className="form-error" role="alert">{ownScheduleError}</div> : ownSchedule.length ? ownSchedule.map(item => <span className="badge" key={item.weekday}>{['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][item.weekday]} · {item.start_time}–{item.end_time}</span>) : <small>No recurring hours set. Contact the salon owner for your schedule.</small>}</div></div>}

    <div className="appointment-filters">
      <div className="appointment-view-tabs" role="tablist" aria-label="Appointment date views">
        {views.map(([key, label]) => <button type="button" role="tab" aria-selected={view === key} className={view === key ? 'selected' : ''} key={key} onClick={() => setView(key)}>{label}</button>)}
      </div>
      <div className="appointment-filter-controls">
        <label>Status<select value={status} onChange={event => setStatus(event.target.value)}>{statuses.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        {!isStaff && <label>Staff member<select value={staffId} onChange={event => setStaffId(event.target.value)}><option value="">All staff</option>{staff.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
        <label>From<input type="date" value={from} onChange={event => setFrom(event.target.value)} aria-label="Start date"/></label>
        <label>To<input type="date" value={to} onChange={event => setTo(event.target.value)} aria-label="End date"/></label>
        {(from || to) && <button type="button" className="quiet-button" onClick={() => { setFrom(''); setTo(''); }}>Clear dates</button>}
      </div>
    </div>

    {!isStaff && staffError && <div className="form-error" role="alert">Staff filter could not load: {staffError}</div>}
    <div className="table-card">
      <div className="table-toolbar">
        <div><b>{viewTitle}</b><small>{pendingCount ? `${pendingCount} pending request${pendingCount === 1 ? '' : 's'} on this page · ` : ''}Africa/Nairobi time</small></div>
        <button className="quiet-button" onClick={() => load()}><RefreshCw size={15}/> Refresh</button>
      </div>
      {loading ? <Loading label="Loading appointments"/> : error ? <ErrorState error={error} retry={() => load()}/> : items.length === 0 ? <Empty title="No appointments found" detail={view === 'upcoming' ? 'New and confirmed bookings will appear here.' : 'Try another view or adjust your filters.'}/> : <>
        <div className="appointment-list">
          {items.map(appointment => <div className={`appointment-entry${appointment.status === 'pending' ? ' is-pending' : ''}`} key={appointment.id}>
            <button className="appointment-card" onClick={() => open(appointment)} aria-label={`Open ${appointment.customer}, ${appointment.service}, ${appointment.status}`}>
              <span className="appointment-date">{dateLabel(appointment.starts_at, { weekday: 'short', day: 'numeric', month: 'short' })}<small>{dateLabel(appointment.starts_at, { year: 'numeric' })}</small></span>
              <span className="client-avatar">{appointment.customer.split(' ').map(part => part[0]).slice(0, 2).join('').toUpperCase()}</span>
              <span className="appointment-info"><b>{appointment.customer}</b><small>{appointment.service} · {appointment.staff}</small></span>
              <span className="appointment-time">{dateLabel(appointment.starts_at, { hour: 'numeric', minute: '2-digit' })}<small>{dateLabel(appointment.ends_at, { hour: 'numeric', minute: '2-digit' })}</small></span>
              {!isStaff && <span className="appointment-price">{kes(appointment.status === 'completed' && appointment.actual_amount_paid_kes != null ? appointment.actual_amount_paid_kes : appointment.price_kes)}{appointment.status === 'completed' && appointment.actual_amount_paid_kes != null && <small>collected</small>}</span>}
              <span className={`badge ${appointment.status}`}>{appointment.status}</span>
              <span className="appointment-reference">{appointment.reference}{appointment.notification_status && <small>{(appointment.notification_channel||'notification').toUpperCase()} {appointment.notification_status.replaceAll('_',' ')}</small>}</span>
            </button>
            {appointment.status === 'pending' && <div className="appointment-quick-actions">
              <button className="quick-confirm" disabled={busyAppointment === appointment.id} onClick={() => updateStatus(appointment, 'confirmed')}>{busyAppointment === appointment.id ? 'Saving…' : 'Confirm'}</button>
              <button className="quick-reject" disabled={busyAppointment === appointment.id} onClick={() => updateStatus(appointment, 'cancelled')}>Reject</button>
            </div>}
          </div>)}
        </div>
        {hasMore && <div className="appointment-load-more">{loadMoreError && <div className="form-error" role="alert">{loadMoreError}</div>}<button className="secondary" disabled={loadingMore} onClick={() => load(cursor, true)}>{loadingMore ? 'Loading…' : 'Load more appointments'} <ChevronDown size={15}/></button></div>}
      </>}
    </div>

    {selected && <Modal title={`Booking ${selected.reference}`} onClose={closeDetails}>
      <div className="booking-detail">{details ? <>
        <div className="detail-status"><span className={`badge ${details.status}`}>{details.status}</span><span>{dateLabel(details.starts_at)}</span></div>
        <div className="detail-lines"><div><UserRound size={16}/><span><b>{details.customer}</b><small>{details.phone} {details.email && `· ${details.email}`}</small></span></div><div><Scissors size={16}/><span><b>{details.service}</b><small>{details.staff} · {details.duration_minutes} minutes</small></span></div><div><Clock3 size={16}/><span><b>{dateLabel(details.starts_at)}</b><small>Ends {dateLabel(details.ends_at, { hour: 'numeric', minute: '2-digit' })}</small></span></div>{!isStaff && <p className="service-price">{kes(details.price_kes)}</p>}</div>
        {!isStaff && <section className="notification-history"><b>Customer notifications</b>{notificationHistory.length?notificationHistory.map(item=>{const state=notificationStatus(item);return <div key={item.id}><span>{item.channel.toUpperCase()} · {(item.notification_type||'notification').replaceAll('_',' ')}</span><span className={`badge ${state.state}`}>{state.label}</span><small>{state.detail&&`${state.detail} `}{item.sent_at?`Accepted ${dateLabel(item.sent_at)}`:`Scheduled ${dateLabel(item.scheduled_at)}`}{item.attempt_count?` · ${item.attempt_count} attempts`:``}{item.provider_reference?` · Provider ID ${item.provider_reference}`:``}{item.last_error?` · ${item.last_error}`:``}</small></div>}):<small>No customer notifications for this appointment.</small>}</section>}
        {message && <div className="form-error" role="alert">{message}</div>}
        {reschedule ? <form className="reschedule-form" onSubmit={saveTime}><label>New date<input type="date" min={dateNairobi()} value={newDate} onChange={event => setNewDate(event.target.value)} required/></label><div className="move-slot-area"><b>Available times</b>{loadingSlots ? <small>Checking the staff schedule…</small> : moveSlots.length === 0 ? <small>No available times on this date. Try another day.</small> : <div className="move-slot-grid">{moveSlots.map(slot => <button type="button" key={slot.starts_at} className={`slot-button${moveSlot?.starts_at === slot.starts_at ? ' picked' : ''}`} onClick={() => setMoveSlot(slot)}>{dateLabel(slot.starts_at, { hour: 'numeric', minute: '2-digit' })}</button>)}</div>}</div><div className="button-row"><button type="button" className="secondary" onClick={() => setReschedule(false)}>Back</button><button className="primary" disabled={busy || !moveSlot}>{busy ? 'Saving…' : 'Save new time'}</button></div></form> : <div className="button-row wrap"><button className="secondary" onClick={() => { setNewDate(dateNairobi(details.starts_at)); setReschedule(true); }} disabled={busy || ['cancelled', 'completed', 'no_show'].includes(details.status)}><RefreshCw size={15}/> Reschedule</button>{details.status === 'pending' && <button className="primary" onClick={() => updateStatus(selected, 'confirmed', true)} disabled={busy}><Check size={15}/> Confirm</button>}{!isStaff && details.status === 'confirmed' && <label className="actual-paid-input">Actual amount collected (KES), optional<input type="number" min="0" step="1" value={actualPaid} onChange={event => setActualPaid(event.target.value)} placeholder={String(details.price_kes)}/></label>}{details.status === 'confirmed' && new Date(details.starts_at) <= new Date() && <button className="secondary" onClick={() => updateStatus(selected, 'no_show', true)} disabled={busy}>Mark no-show</button>}{details.status === 'confirmed' && <button className="primary" onClick={() => updateStatus(selected, 'completed', true, isStaff ? undefined : (actualPaid === '' ? null : Number(actualPaid)))} disabled={busy}><Check size={15}/> Mark completed</button>}{!['cancelled', 'completed', 'no_show'].includes(details.status) && <button className="danger-button" onClick={() => updateStatus(selected, 'cancelled', true)} disabled={busy}><X size={15}/> Cancel booking</button>}</div>}
      </> : <Loading/>}</div>
    </Modal>}
    {creating && <NewAppointmentModal user={user} onClose={() => setCreating(false)} onCreated={appointment => { setView('all'); setFrom(dateNairobi(appointment.starts_at)); setTo(dateNairobi(appointment.starts_at)); setCreating(false); }}/>} 
  </>;
}

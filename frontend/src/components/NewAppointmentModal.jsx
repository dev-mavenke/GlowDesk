import React from 'react';
import { useNavigate } from 'react-router-dom';
import { api, json, dateNairobi, dateLabel, kes } from '../api';
import Modal from './Modal';
import { Empty, Loading } from './States';

export default function NewAppointmentModal({ user, onClose, onCreated }) {
  const navigate = useNavigate();
  const initialCustomers = React.useRef([]);
  const [customers, setCustomers] = React.useState([]);
  const [services, setServices] = React.useState([]);
  const [staff, setStaff] = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState('');
  const [error, setError] = React.useState('');
  const [customerSearch, setCustomerSearch] = React.useState('');
  const [customerId, setCustomerId] = React.useState('');
  const [serviceId, setServiceId] = React.useState('');
  const [staffId, setStaffId] = React.useState('');
  const [date, setDate] = React.useState(dateNairobi());
  const [slots, setSlots] = React.useState([]);
  const [slot, setSlot] = React.useState(null);
  const [loadingSlots, setLoadingSlots] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    Promise.all([api('/customers'), api('/services'), api('/staff')])
      .then(([customerData, serviceData, staffData]) => {
        if (!active) return;
        initialCustomers.current = customerData.customers;
        setCustomers(customerData.customers);
        setServices(serviceData.services);
        setStaff(staffData.staff.filter(member => member.active));
      })
      .catch(err => active && setLoadError(err.message))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, []);

  React.useEffect(() => {
    if (!customerSearch.trim()) { if (initialCustomers.current.length) setCustomers(initialCustomers.current); return; }
    let active = true;
    const timer = setTimeout(() => api(`/customers?q=${encodeURIComponent(customerSearch.trim())}`)
      .then(data => active && setCustomers(data.customers))
      .catch(err => active && setError(err.message)), 200);
    return () => { active = false; clearTimeout(timer); };
  }, [customerSearch]);

  const qualifiedStaff = React.useMemo(() => staff.filter(member => member.services.some(service => service.id === serviceId)), [staff, serviceId]);
  React.useEffect(() => {
    if (!serviceId || !staffId || !date) { setSlots([]); setSlot(null); return; }
    let active = true;
    setLoadingSlots(true); setSlot(null); setError('');
    api(`/public/${encodeURIComponent(user.business_slug)}/availability?date=${date}&serviceId=${serviceId}&staffId=${staffId}`)
      .then(data => active && setSlots(data.slots))
      .catch(err => active && setError(err.message))
      .finally(() => active && setLoadingSlots(false));
    return () => { active = false; };
  }, [user.business_slug, serviceId, staffId, date]);

  async function submit(event) {
    event.preventDefault();
    if (!customerId || !serviceId || !staffId || !slot) return;
    setBusy(true); setError('');
    try {
      const result = await api('/appointments', json('POST', { customerId, serviceId, staffId, startsAt: new Date(slot.starts_at).toISOString() }));
      await onCreated(result.appointment);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  return <Modal title="Add appointment" onClose={onClose} wide>
    {loading ? <Loading label="Loading your customers and schedule"/> : loadError ? <div className="form-error" role="alert">{loadError}</div> : !initialCustomers.current.length ? <div className="form-stack"><Empty title="Add a customer first" detail="Choose a saved customer for this appointment. Walk-ins can be added from the customer directory."/><button type="button" className="primary" onClick={() => { onClose(); navigate('/customers'); }}>Open customer directory</button></div> : !services.length ? <Empty title="No active services" detail="Add a service before creating an appointment."/> : <form className="form-stack" onSubmit={submit}>
      <label>Find customer<input value={customerSearch} onChange={event => setCustomerSearch(event.target.value)} placeholder="Search by name, phone or email"/>{customerSearch && !customers.length && <small>No customers match that search.</small>}</label>
      <label>Customer<select value={customerId} onChange={event => setCustomerId(event.target.value)} required><option value="">Select a customer</option>{customers.map(customer => <option key={customer.id} value={customer.id}>{customer.name} · {customer.phone}</option>)}</select></label>
      <label>Service<select value={serviceId} onChange={event => { setServiceId(event.target.value); setStaffId(''); setSlot(null); }} required><option value="">Select a service</option>{services.map(service => <option key={service.id} value={service.id}>{service.name} · {kes(service.price_kes)} · {service.duration_minutes} min</option>)}</select></label>
      <label>Professional<select value={staffId} onChange={event => setStaffId(event.target.value)} required disabled={!serviceId}><option value="">Select a professional</option>{qualifiedStaff.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      <label>Date<input type="date" min={dateNairobi()} value={date} onChange={event => setDate(event.target.value)} required/></label>
      <div className="move-slot-area"><b>Available times</b>{loadingSlots ? <small>Checking the staff schedule…</small> : !serviceId || !staffId ? <small>Select a service and professional to check availability.</small> : slots.length === 0 ? <small>No available times on this date. Choose another day.</small> : <div className="move-slot-grid">{slots.map(item => <button type="button" key={item.starts_at} className={`slot-button${slot?.starts_at === item.starts_at ? ' picked' : ''}`} onClick={() => setSlot(item)}>{dateLabel(item.starts_at, { hour: 'numeric', minute: '2-digit' })}</button>)}</div>}</div>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="button-row"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !customerId || !serviceId || !staffId || !slot}>{busy ? 'Saving…' : 'Create appointment'}</button></div>
    </form>}
  </Modal>;
}

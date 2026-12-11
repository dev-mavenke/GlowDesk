import { authClient } from './neon-auth.js';

const base = (import.meta.env?.VITE_API_URL || '').replace(/\/$/, '');

export async function api(path, options = {}) {
  const isPublic = path.startsWith('/public/');
  let token = null;
  if (authClient && !isPublic) {
    try {
      const sessionResult = await authClient.getSession();
      token = sessionResult.data?.session?.token || null;
    } catch {}
  }
  if (!isPublic) token ||= localStorage.getItem('glowdesk_token');
  const response = await fetch(`${base}/api${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(localStorage.getItem('glowdesk_business_id') && !isPublic ? { 'X-GlowDesk-Business-Id': localStorage.getItem('glowdesk_business_id') } : {}),
      ...options.headers,
    },
  });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && token) { localStorage.removeItem('glowdesk_token'); window.dispatchEvent(new Event('glowdesk:unauthorized')); }
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

export const json = (method, body) => ({ method, body: JSON.stringify(body) });
export const dateNairobi = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
export const dateLabel = (value, options = { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) => new Intl.DateTimeFormat('en-KE', { ...options, timeZone: 'Africa/Nairobi' }).format(new Date(value));
export const kes = value => new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES', maximumFractionDigits: 0 }).format(Number(value || 0)).replace(/^Ksh/, 'KSh');
export const initials = value => String(value || '').split(/\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase();
export const asNairobiTimestamp = (date, time) => new Date(`${date}T${time}:00+03:00`).toISOString();

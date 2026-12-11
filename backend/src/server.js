import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import https from 'node:https';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { z } from 'zod';
import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { poolConfig } from './db/config.js';
import { dashboardAnalyticsSql, normalizeAnalyticsPeriod } from './analytics.js';
import { cancelPendingAppointmentNotifications, createSmsAdapter, createWhatsAppAdapter, isWhatsAppConfigured, processDueNotifications, processDueWhatsAppNotifications, queueAppointmentNotifications, queueWhatsAppNotifications } from './notifications.js';

const app = express();
const allowedOrigins = new Set([process.env.CLIENT_URL, ...(process.env.CORS_ORIGINS || '').split(',')].filter(Boolean).map(x => x.trim().replace(/\/$/, '')));
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin(origin, cb) { if (!origin || allowedOrigins.has(origin.replace(/\/$/, ''))) return cb(null, true); return cb(new Error('Origin is not allowed by CORS')); }, credentials: true }));
app.use(express.json({ limit: '1mb', verify(req,_res,buffer){req.rawBody=Buffer.from(buffer);} }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }));
const verificationResendLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 1,
  standardHeaders: true,
  legacyHeaders: false
});
const { Pool } = pg;
const pool = process.env.DATABASE_URL ? new Pool(poolConfig({ max: Number(process.env.DB_POOL_MAX || 5) })) : null;
const query = async (sql, values = []) => { if (!pool) throw new Error('Database is not configured'); return pool.query(sql, values); };
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
let managedJwks;
function ipv4HttpsFetch(url, options) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: options.method,
      headers: options.headers,
      signal: options.signal,
      family: 4,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode,
        statusText: response.statusMessage,
        headers: response.headers,
      })));
    });
    request.on('error', reject);
    request.end();
  });
}
function logManagedTokenFailure(error) {
  console.warn(`Neon Auth token verification failed (${error?.code || error?.cause?.code || error?.name || 'Error'})`);
}
async function verifyManagedToken(token) {
  const baseUrl = process.env.NEON_AUTH_BASE_URL;
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL || (baseUrl && `${baseUrl.replace(/\/$/, '')}/.well-known/jwks.json`);
  if (!baseUrl || !jwksUrl) throw new Error('Neon Auth is not configured');
  managedJwks ||= createRemoteJWKSet(new URL(jwksUrl), process.env.AUTH_FORCE_IPV4 === 'true' ? { [customFetch]: ipv4HttpsFetch } : undefined);
  const origin = new URL(baseUrl).origin;
  const { payload } = await jwtVerify(token, managedJwks, { algorithms: ['EdDSA'], issuer: origin, audience: origin });
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') throw new Error('Invalid Neon Auth identity');
  return payload;
}
async function isManagedEmailVerified(identity) {
  if (!pool) return false;
  const schema = process.env.NEON_AUTH_DB_SCHEMA || 'neon_auth';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid Neon Auth database schema configuration');
  const result = await query(`SELECT "emailVerified" FROM "${schema}"."user" WHERE id=$1 AND lower(email)=lower($2) LIMIT 1`, [identity.sub, identity.email]);
  return result.rows[0]?.emailVerified === true;
}
function bearerToken(req) {
  return req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
}
const managedIdentity = asyncRoute(async (req, res, next) => {
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try { req.managedIdentity = await verifyManagedToken(token); }
  catch (error) { logManagedTokenFailure(error); return res.status(401).json({ error: 'Invalid or expired session' }); }
  if (!await isManagedEmailVerified(req.managedIdentity)) return res.status(403).json({ error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
  next();
});
const auth = asyncRoute(async (req, res, next) => {
  if (req.user) return next();
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  let member;
  try {
    let decoded = null;
    if (process.env.JWT_SECRET) { try { decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }); } catch {} }
    if (decoded?.sub && process.env.NEON_AUTH_BASE_URL) return res.status(401).json({ error: 'Use Neon Auth to sign in' });
    if (decoded?.sub) member = await query(`SELECT bm.business_id,bm.role,u.id,u.email,u.name,b.name AS business_name,b.slug AS business_slug,
      msa.staff_id
      FROM business_members bm JOIN users u ON u.id=bm.user_id JOIN businesses b ON b.id=bm.business_id
      LEFT JOIN member_staff_assignments msa ON msa.business_id=bm.business_id AND msa.user_id=bm.user_id
      WHERE bm.user_id=$1 AND ($2::uuid IS NULL OR bm.business_id=$2) ORDER BY CASE bm.role WHEN 'owner' THEN 0 WHEN 'staff' THEN 1 ELSE 2 END LIMIT 1`,[decoded.sub,req.headers['x-glowdesk-business-id']||null]);
    else {
      const identity = await verifyManagedToken(token);
      if (!await isManagedEmailVerified(identity)) return res.status(403).json({ error: 'Email verification required', code: 'EMAIL_NOT_VERIFIED' });
      member = await query(`SELECT bm.business_id,bm.role,u.id,u.email,u.name,b.name AS business_name,b.slug AS business_slug,
      msa.staff_id
      FROM business_members bm JOIN users u ON u.id=bm.user_id JOIN businesses b ON b.id=bm.business_id
      LEFT JOIN member_staff_assignments msa ON msa.business_id=bm.business_id AND msa.user_id=bm.user_id
      WHERE u.neon_auth_user_id=$1 AND ($2::uuid IS NULL OR bm.business_id=$2) ORDER BY CASE bm.role WHEN 'owner' THEN 0 WHEN 'staff' THEN 1 ELSE 2 END LIMIT 1`,[identity.sub,req.headers['x-glowdesk-business-id']||null]);
    }
    } catch (error) {
      if (/^[0-9A-Z]{5}$/.test(String(error?.code || ''))) return next(error);
      logManagedTokenFailure(error); return res.status(401).json({ error: 'Invalid or expired session' });
    }
  if (!member?.rowCount) return res.status(403).json({error:'No business access'});
  if (!['owner','staff'].includes(member.rows[0].role)) return res.status(403).json({error:'No valid workspace role'});
  if (member.rows[0].role === 'staff' && !member.rows[0].staff_id) return res.status(403).json({error:'Staff login is not assigned to a staff profile'});
  req.user = { ...member.rows[0], businessId: member.rows[0].business_id }; next();
});
const customerAccount = asyncRoute(async (req, res, next) => {
  const identity = req.managedIdentity;
  const account = await query(`INSERT INTO customer_accounts(neon_auth_user_id,email,name)
    VALUES($1,$2,$3) ON CONFLICT(neon_auth_user_id) DO UPDATE SET email=EXCLUDED.email,updated_at=now()
    RETURNING id,email,name,phone,sms_notifications_consent,whatsapp_notifications_consent,preferred_notification_channel`,
    [identity.sub, identity.email.toLowerCase(), String(identity.name || '').slice(0,120)]);
  req.customerAccount = account.rows[0];
  next();
});
const allowRoles = (...roles) => (req,res,next) => {
  if (!req.user?.role || !roles.includes(req.user.role)) return res.status(403).json({error:'You do not have permission to perform this action'});
  next();
};
const allowNotificationSettings = allowRoles('owner');
const ownerOnly = allowRoles('owner');
const manager = allowRoles('owner');
// Server-side default-deny route groups. Individual appointment routes add
// assigned-staff scoping below; UI navigation is only a convenience layer.
app.use('/api/services', auth, manager);
app.get('/api/staff/me/schedule', auth, allowRoles('staff'), asyncRoute(async(req,res)=>{
  const result=await query("SELECT weekday,to_char(start_time,'HH24:MI') AS start_time,to_char(end_time,'HH24:MI') AS end_time FROM staff_schedules WHERE business_id=$1 AND staff_id=$2 AND active ORDER BY weekday",[req.user.businessId,req.user.staff_id]);
  res.json({schedule:result.rows});
}));
app.use('/api/staff', auth, manager);
app.use('/api/customers', auth, manager);
app.use('/api/dashboard', auth, manager);
app.use('/api/settings/notifications', auth, allowNotificationSettings);
app.use('/api/settings/whatsapp', auth, allowNotificationSettings);
app.use('/api/settings/booking', auth, ownerOnly);
app.use('/api/members', auth, ownerOnly);
app.use('/api/customer', managedIdentity, customerAccount);
app.use('/api/appointments', auth, allowRoles('owner','staff'));
app.use('/api/appointments/:id/notifications', auth, manager);
app.use('/api/appointments/:id', auth, asyncRoute(async(req,res,next)=>{
  if(req.user.role!=='staff')return next();
  const assigned=await query('SELECT 1 FROM appointments WHERE id=$1 AND business_id=$2 AND staff_id=$3',[req.params.id,req.user.businessId,req.user.staff_id]);
  if(!assigned.rowCount)return res.status(404).json({error:'Appointment not found'});
  next();
}));
app.get('/api/health', asyncRoute(async (_req, res) => { if (!pool) return res.status(503).json({ status: 'error', database: 'not_configured' }); await query('SELECT 1'); res.json({ status: 'ok', database: 'connected' }); }));
app.get('/api/webhooks/whatsapp', (req,res)=>{const mode=req.query['hub.mode'],token=req.query['hub.verify_token'],challenge=req.query['hub.challenge'];if(mode==='subscribe'&&token&&token===process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN)return res.status(200).send(challenge);res.sendStatus(403);});
app.post('/api/webhooks/whatsapp',asyncRoute(async(req,res)=>{const secret=process.env.WHATSAPP_APP_SECRET,signature=req.headers['x-hub-signature-256'];if(!secret||typeof signature!=='string'||!req.rawBody)return res.sendStatus(401);const expected=`sha256=${createHmac('sha256',secret).update(req.rawBody).digest('hex')}`;const left=Buffer.from(signature),right=Buffer.from(expected);if(left.length!==right.length||!timingSafeEqual(left,right))return res.sendStatus(401);const updates=[],messages=[];for(const entry of req.body.entry||[])for(const change of entry.changes||[]){for(const status of change.value?.statuses||[])updates.push(status);for(const message of change.value?.messages||[])messages.push(message);}for(const update of updates){const delivery=String(update.status||'').toLowerCase();if(!['sent','delivered','read','failed'].includes(delivery))continue;await query("UPDATE notifications SET delivery_status=CASE WHEN delivery_status IN ('delivered','read') AND $1 IN ('sent','failed') THEN delivery_status WHEN $1='failed' THEN 'failed' WHEN delivery_status='read' THEN 'read' WHEN $1='delivered' THEN 'delivered' WHEN $1='sent' AND delivery_status IS NULL THEN 'sent' ELSE delivery_status END,status=CASE WHEN $1='failed' AND status IN ('sent','unknown') AND COALESCE(delivery_status,'') NOT IN ('delivered','read') THEN 'failed' WHEN status='unknown' AND $1 IN ('sent','delivered','read') THEN 'sent' ELSE status END,last_error=CASE WHEN $1='failed' THEN COALESCE($2,last_error) WHEN status='unknown' AND $1 IN ('sent','delivered','read') THEN NULL ELSE last_error END,updated_at=now() WHERE channel='whatsapp' AND payload->>'providerReference'=$3",[delivery,update.errors?.[0]?.title||update.errors?.[0]?.message||null,update.id]);}for(const message of messages){if(!/^(stop|unsubscribe|opt\s*out)$/i.test(String(message.text?.body||'').trim()))continue;const phone=normalizeCustomerPhone(message.from);if(!phone)continue;await query(`UPDATE customers SET whatsapp_notifications_consent=false,updated_at=now() WHERE regexp_replace(COALESCE(whatsapp_phone,phone),'[^0-9]','','g')=$1 AND whatsapp_notifications_consent`,[phone.replace(/\D/g,'')]);await query(`UPDATE notifications n SET status='cancelled',last_error='Customer opted out of WhatsApp',updated_at=now() FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id WHERE n.appointment_id=a.id AND n.business_id=a.business_id AND n.channel='whatsapp' AND n.status='queued' AND regexp_replace(COALESCE(c.whatsapp_phone,c.phone),'[^0-9]','','g')=$1`,[phone.replace(/\D/g,'')]);}res.sendStatus(200);}));
const authInput = z.object({ name: z.string().trim().min(2).max(120), businessName: z.string().trim().min(2).max(120), email: z.string().email().max(255).transform(v => v.toLowerCase()), password: z.string().min(10).max(128) });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const d = new Date(`${value}T00:00:00.000Z`); return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value; });
function normalizeCustomerPhone(value) {
  const input = String(value || '').trim();
  if (!input || !/^\+?[\d\s().-]+$/.test(input)) return null;
  let digits = input.replace(/\D/g, '');
  if (input.startsWith('00')) digits = digits.slice(2);
  else if (input.startsWith('+')) { /* Explicit international number. */ }
  else if (digits.startsWith('254') && digits.length === 12) { /* Kenyan international number without plus. */ }
  else if (digits.length === 10 && digits.startsWith('0')) digits = `254${digits.slice(1)}`;
  else if (digits.length === 9) digits = `254${digits}`;
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return `+${digits}`;
}
function customerPhoneAliases(phone) {
  const digits = phone.slice(1);
  const aliases = new Set([digits, `00${digits}`]);
  if (digits.startsWith('254') && digits.length === 12) {
    aliases.add(`0${digits.slice(3)}`);
    aliases.add(digits.slice(3));
  }
  return [...aliases];
}
function normalizeCustomerName(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}
class CustomerPhoneConflict extends Error {}
async function lockCustomerPhone(client, businessId, phone) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [businessId, phone]);
}
async function findOrCreateCustomer(client, businessId, phone, customer) {
  const matches = await client.query(`SELECT id,name,phone,email,notes,created_at FROM customers
    WHERE business_id=$1 AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY($2::text[])
    ORDER BY created_at,id FOR UPDATE`, [businessId, customerPhoneAliases(phone)]);
  if (matches.rowCount > 1) throw new CustomerPhoneConflict('Multiple customer records match this phone number. Ask the salon to review the records.');
  if (matches.rowCount === 1) {
    const existing = matches.rows[0];
    if (normalizeCustomerName(existing.name) !== normalizeCustomerName(customer.name)) {
      throw new CustomerPhoneConflict('This phone number could not be matched safely. Please contact the salon.');
    }
    if (existing.phone !== phone || customer.smsNotificationsConsent !== undefined || customer.whatsappNotificationsConsent !== undefined) {
      const updated = await client.query('UPDATE customers SET phone=$1,sms_notifications_consent=CASE WHEN $2::boolean IS NULL THEN sms_notifications_consent ELSE $2 END,whatsapp_notifications_consent=CASE WHEN $3::boolean IS NULL THEN whatsapp_notifications_consent ELSE $3 END,whatsapp_phone=COALESCE($4,whatsapp_phone),preferred_notification_channel=COALESCE($5,preferred_notification_channel),email=COALESCE(email,$6),updated_at=now() WHERE id=$7 AND business_id=$8 RETURNING id,name,phone,email,notes,created_at', [phone, customer.smsNotificationsConsent === undefined ? null : Boolean(customer.smsNotificationsConsent), customer.whatsappNotificationsConsent===undefined?null:Boolean(customer.whatsappNotificationsConsent),customer.whatsappPhone||null,customer.preferredNotificationChannel||null,customer.email||null,existing.id,businessId]);
      return { customer: updated.rows[0], created: false };
    }
    return { customer: existing, created: false };
  }
  const created = await client.query("INSERT INTO customers(business_id,name,phone,email,notes,sms_notifications_consent,whatsapp_notifications_consent,whatsapp_phone,preferred_notification_channel) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,name,phone,email,notes,created_at", [businessId, customer.name, phone, customer.email || null, customer.notes || '', Boolean(customer.smsNotificationsConsent),Boolean(customer.whatsappNotificationsConsent),customer.whatsappPhone||null,customer.preferredNotificationChannel||'sms']);
  return { customer: created.rows[0], created: true };
}
class AppointmentSlotError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
async function validateAppointmentSlot(client, { businessId, staffId, serviceId, startsAt, timezone, excludeAppointmentId = null }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [businessId, staffId]);
  const limits = await client.query(`SELECT b.timezone, COALESCE((bs.booking_rules->>'maxAdvanceDays')::int,30) AS max_advance_days,
      COALESCE((bs.booking_rules->>'minNoticeHours')::int,2) AS min_notice_hours
    FROM businesses b LEFT JOIN business_settings bs ON bs.business_id=b.id WHERE b.id=$1`, [businessId]);
  if (!limits.rowCount) throw new AppointmentSlotError('Salon not found.', 404);
  const restrictions = limits.rows[0];
  const dateCheck = await client.query(`SELECT (($1::timestamptz AT TIME ZONE $2)::date <= (now() AT TIME ZONE $2)::date + $3::int) AS within_window,
      ($1::timestamptz >= now() + ($4::text || ' hours')::interval) AS notice_ok`, [startsAt, timezone, restrictions.max_advance_days, restrictions.min_notice_hours]);
  if (!dateCheck.rows[0].within_window)
    throw new AppointmentSlotError(`Bookings can be made up to ${restrictions.max_advance_days} days in advance.`, 400);
  if (!dateCheck.rows[0].notice_ok) throw new AppointmentSlotError(`Please book at least ${restrictions.min_notice_hours} hours ahead.`, 400);
  const service = await client.query(`SELECT sv.duration_minutes FROM services sv
    JOIN staff_services ss ON ss.service_id=sv.id AND ss.business_id=sv.business_id
    JOIN staff st ON st.id=ss.staff_id AND st.business_id=ss.business_id
    WHERE sv.id=$1 AND st.id=$2 AND sv.business_id=$3 AND sv.active AND st.active FOR UPDATE OF st`, [serviceId, staffId, businessId]);
  if (!service.rowCount) throw new AppointmentSlotError('That professional is not available for this service.');
  const start = new Date(startsAt);
  const end = new Date(start.getTime() + service.rows[0].duration_minutes * 60000);
  const local = await client.query('SELECT EXTRACT(DOW FROM $1::timestamptz AT TIME ZONE $2)::int AS weekday, ($1::timestamptz AT TIME ZONE $2)::time AS start_time, ($3::timestamptz AT TIME ZONE $2)::time AS end_time', [start, timezone, end]);
  const schedule = await client.query(`SELECT 1 FROM staff_schedules
    WHERE staff_id=$1 AND business_id=$2 AND weekday=$3 AND active AND start_time<=$4 AND end_time>=$5
      AND mod(EXTRACT(EPOCH FROM ($4::time-start_time))::int,900)=0`, [staffId, businessId, local.rows[0].weekday, local.rows[0].start_time, local.rows[0].end_time]);
  if (!schedule.rowCount) throw new AppointmentSlotError('The professional is not scheduled for that slot.');
  const breaks = await client.query(`SELECT 1 FROM staff_breaks WHERE staff_id=$1 AND business_id=$2 AND weekday=$3
    AND start_time<$5 AND end_time>$4 LIMIT 1`, [staffId, businessId, local.rows[0].weekday, local.rows[0].start_time, local.rows[0].end_time]);
  if (breaks.rowCount) throw new AppointmentSlotError('That time overlaps the professionalÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢s break.');
  const conflict = await client.query(`SELECT 1 FROM appointments WHERE business_id=$1 AND staff_id=$2
    AND ($3::uuid IS NULL OR id<>$3) AND status IN ('pending','confirmed') AND starts_at<$5 AND ends_at>$4 LIMIT 1`, [businessId, staffId, excludeAppointmentId, start, end]);
  if (conflict.rowCount) throw new AppointmentSlotError('That time has just been booked. Please choose another slot.');
  return { start, end, durationMinutes: service.rows[0].duration_minutes };
}
app.post('/api/auth/register', asyncRoute(async (req, res) => {
  if (process.env.NEON_AUTH_BASE_URL) return res.status(410).json({ error: 'Use Neon Auth to create an account' });
  if (!pool) return res.status(503).json({error:'Database is not configured'});
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) return res.status(503).json({error:'Authentication is not configured'});
  const parsed=authInput.safeParse(req.body); if(!parsed.success) return res.status(400).json({error:parsed.error.issues[0].message});
  const {name,businessName,email,password}=parsed.data; const client=await pool.connect();
  try { await client.query('BEGIN'); const userId=randomUUID(), businessId=randomUUID(); const slug=`${businessName.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,45)}-${businessId.slice(0,6)}`; const hash=await bcrypt.hash(password,12); await client.query('INSERT INTO users(id,email,password_hash,name) VALUES($1,$2,$3,$4)',[userId,email,hash,name]); await client.query('INSERT INTO businesses(id,name,slug) VALUES($1,$2,$3)',[businessId,businessName,slug]); await client.query("INSERT INTO business_members(business_id,user_id,role) VALUES($1,$2,'owner')",[businessId,userId]); await client.query('INSERT INTO business_settings(business_id) VALUES($1)',[businessId]); await client.query('COMMIT'); const token=jwt.sign({sub:userId},process.env.JWT_SECRET,{expiresIn:'12h'}); res.status(201).json({token,user:{id:userId,name,email,businessId,business_name:businessName,business_slug:slug,role:'owner'}}); }
  catch(error){await client.query('ROLLBACK'); if(error.code==='23505') return res.status(409).json({error:'An account with that email already exists'}); throw error;} finally{client.release();}
}));
app.post('/api/auth/verification-resend-limit', verificationResendLimit, (req, res) => {
  const parsed = z.object({ email: z.string().email().max(254) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid email address' });
  res.json({ allowed: true });
});
app.post('/api/auth/register-neon', managedIdentity, asyncRoute(async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database is not configured' });
  const parsed = z.object({ name: z.string().trim().min(2).max(120), businessName: z.string().trim().min(2).max(120) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  const identity = req.managedIdentity;
  const name = parsed.data.name;
  const email = identity.email.toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [identity.sub]);
    const existing = await client.query(`SELECT u.id,u.email,u.name,bm.business_id,bm.role,b.name AS business_name,b.slug AS business_slug
      FROM users u LEFT JOIN business_members bm ON bm.user_id=u.id AND bm.role='owner'
      LEFT JOIN businesses b ON b.id=bm.business_id
      WHERE u.neon_auth_user_id=$1 ORDER BY bm.role LIMIT 1 FOR UPDATE OF u`, [identity.sub]);
    if (existing.rowCount && existing.rows[0].business_id) {
      const prior = existing.rows[0];
      await client.query('COMMIT');
      return res.status(200).json({ user: { id: prior.id, email: prior.email, name: prior.name, businessId: prior.business_id, business_name: prior.business_name, business_slug: prior.business_slug, role: prior.role } });
    }
    const userId = existing.rowCount ? existing.rows[0].id : randomUUID();
    const businessId = randomUUID();
    const slug = `${parsed.data.businessName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 45)}-${businessId.slice(0, 6)}`;
    if (!existing.rowCount) await client.query('INSERT INTO users(id,email,password_hash,name,neon_auth_user_id) VALUES($1,$2,NULL,$3,$4)', [userId, email, name, identity.sub]);
    await client.query('INSERT INTO businesses(id,name,slug) VALUES($1,$2,$3)', [businessId, parsed.data.businessName, slug]);
    await client.query("INSERT INTO business_members(business_id,user_id,role) VALUES($1,$2,'owner')", [businessId, userId]);
    await client.query('INSERT INTO business_settings(business_id) VALUES($1)', [businessId]);
    await client.query('COMMIT');
    res.status(201).json({ user: { id: userId, email, name, businessId, business_name: parsed.data.businessName, business_slug: slug, role: 'owner' } });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: 'An account with that email already exists' });
    throw error;
  } finally { client.release(); }
}));
app.post('/api/auth/login', asyncRoute(async(req,res)=>{if(process.env.NEON_AUTH_BASE_URL)return res.status(410).json({error:'Use Neon Auth to sign in'});if(!pool)return res.status(503).json({error:'Database is not configured'});if(!process.env.JWT_SECRET||process.env.JWT_SECRET.length<32)return res.status(503).json({error:'Authentication is not configured'});const parsed=z.object({email:z.string().email().transform(v=>v.toLowerCase()),password:z.string().min(1)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Enter a valid email and password'});const r=await query('SELECT u.id,u.email,u.name,u.password_hash,bm.business_id,bm.role,b.name AS business_name,b.slug AS business_slug FROM users u JOIN business_members bm ON bm.user_id=u.id JOIN businesses b ON b.id=bm.business_id WHERE u.email=$1 ORDER BY bm.role LIMIT 1',[parsed.data.email]);if(!r.rowCount||!r.rows[0].password_hash||!await bcrypt.compare(parsed.data.password,r.rows[0].password_hash))return res.status(401).json({error:'Email or password is incorrect'});const u=r.rows[0];res.json({token:jwt.sign({sub:u.id},process.env.JWT_SECRET,{expiresIn:'12h'}),user:{id:u.id,email:u.email,name:u.name,businessId:u.business_id,business_name:u.business_name,business_slug:u.business_slug,role:u.role}});}));
app.get('/api/auth/me',auth,(req,res)=>res.json({user:req.user}));
app.get('/api/auth/workspaces',auth,asyncRoute(async(req,res)=>{const r=await query(`SELECT bm.business_id AS id,b.name,b.slug,bm.role,msa.staff_id
  FROM business_members bm JOIN businesses b ON b.id=bm.business_id
  LEFT JOIN member_staff_assignments msa ON msa.business_id=bm.business_id AND msa.user_id=bm.user_id
  WHERE bm.user_id=$1
  ORDER BY CASE bm.role WHEN 'owner' THEN 0 ELSE 1 END,b.name`,[req.user.id]);res.json({workspaces:r.rows});}));
app.get('/api/members',auth,ownerOnly,asyncRoute(async(req,res)=>{const r=await query(`SELECT u.id,u.name,u.email,bm.role,msa.staff_id,st.name AS staff_name
  FROM business_members bm JOIN users u ON u.id=bm.user_id
  LEFT JOIN member_staff_assignments msa ON msa.business_id=bm.business_id AND msa.user_id=bm.user_id
  LEFT JOIN staff st ON st.id=msa.staff_id AND st.business_id=bm.business_id
  WHERE bm.business_id=$1 ORDER BY CASE bm.role WHEN 'owner' THEN 0 ELSE 1 END,u.name`,[req.user.businessId]);res.json({members:r.rows});}));
app.post('/api/members',auth,ownerOnly,asyncRoute(async(req,res)=>{const p=z.object({email:z.string().email().transform(v=>v.toLowerCase()),role:z.literal('staff'),staffId:z.string().uuid()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide a valid existing account, role and staff assignment'});const found=await query('SELECT id FROM users WHERE email=$1',[p.data.email]);if(!found.rowCount)return res.status(404).json({error:'This user must create an account before they can be added to the salon'});const userId=found.rows[0].id;const c=await pool.connect();try{await c.query('BEGIN');const owner=await c.query("SELECT 1 FROM business_members WHERE business_id=$1 AND user_id=$2 AND role='owner' FOR UPDATE",[req.user.businessId,userId]);if(owner.rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'Owner access cannot be changed through member management'});}if(p.data.staffId){const staff=await c.query('SELECT 1 FROM staff WHERE id=$1 AND business_id=$2 FOR KEY SHARE',[p.data.staffId,req.user.businessId]);if(!staff.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Staff profile not found in this salon'});}}await c.query('INSERT INTO business_members(business_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(business_id,user_id) DO UPDATE SET role=EXCLUDED.role',[req.user.businessId,userId,p.data.role]);await c.query('DELETE FROM member_staff_assignments WHERE business_id=$1 AND user_id=$2',[req.user.businessId,userId]);await c.query('INSERT INTO member_staff_assignments(business_id,user_id,staff_id) VALUES($1,$2,$3)',[req.user.businessId,userId,p.data.staffId]);await c.query('COMMIT');res.status(201).json({ok:true});}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'That staff profile is already linked to another login'});throw e;}finally{c.release();}}));
app.delete('/api/members/:userId',auth,ownerOnly,asyncRoute(async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const member=await c.query('SELECT role FROM business_members WHERE business_id=$1 AND user_id=$2 FOR UPDATE',[req.user.businessId,req.params.userId]);if(!member.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Salon member not found'});}if(member.rows[0].role==='owner'||req.params.userId===req.user.id){await c.query('ROLLBACK');return res.status(409).json({error:'Owner access cannot be removed through member management'});}await c.query('DELETE FROM business_members WHERE business_id=$1 AND user_id=$2',[req.user.businessId,req.params.userId]);await c.query('COMMIT');res.status(204).end();}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}));
app.get('/api/settings/notifications',auth,asyncRoute(async(req,res)=>{const r=await query('SELECT sms_notifications_enabled,sms_reminder_24h_enabled,sms_reminder_2h_enabled,sms_sender_id FROM business_settings WHERE business_id=$1',[req.user.businessId]);res.json({settings:r.rows[0]||{sms_notifications_enabled:false,sms_reminder_24h_enabled:true,sms_reminder_2h_enabled:false,sms_sender_id:''},providerConfigured:Boolean(createSmsAdapter())});}));
app.put('/api/settings/notifications',auth,asyncRoute(async(req,res)=>{if(req.user.role!=='owner')return res.status(403).json({error:'Only salon owners can change notification settings'});const p=z.object({smsNotificationsEnabled:z.boolean(),reminder24hEnabled:z.boolean(),reminder2hEnabled:z.boolean(),senderId:z.string().trim().max(30).default('')}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide valid notification settings'});const r=await query(`INSERT INTO business_settings(business_id,sms_notifications_enabled,sms_reminder_24h_enabled,sms_reminder_2h_enabled,sms_sender_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(business_id) DO UPDATE SET sms_notifications_enabled=EXCLUDED.sms_notifications_enabled,sms_reminder_24h_enabled=EXCLUDED.sms_reminder_24h_enabled,sms_reminder_2h_enabled=EXCLUDED.sms_reminder_2h_enabled,sms_sender_id=EXCLUDED.sms_sender_id RETURNING sms_notifications_enabled,sms_reminder_24h_enabled,sms_reminder_2h_enabled,sms_sender_id`,[req.user.businessId,p.data.smsNotificationsEnabled,p.data.reminder24hEnabled,p.data.reminder2hEnabled,p.data.senderId]);if(!p.data.smsNotificationsEnabled)await query("UPDATE notifications SET status='cancelled',last_error='SMS notifications disabled by salon',updated_at=now() WHERE business_id=$1 AND channel='sms' AND status='queued'",[req.user.businessId]);else await query("UPDATE notifications SET status='cancelled',last_error='Reminder disabled by salon',updated_at=now() WHERE business_id=$1 AND channel='sms' AND status='queued' AND ((notification_type='reminder_24h' AND NOT $2) OR (notification_type='reminder_2h' AND NOT $3))",[req.user.businessId,p.data.reminder24hEnabled,p.data.reminder2hEnabled]);res.json({settings:r.rows[0],providerConfigured:Boolean(createSmsAdapter())});}));
app.get('/api/settings/booking',auth,asyncRoute(async(req,res)=>{const r=await query("SELECT COALESCE((booking_rules->>'maxAdvanceDays')::int,30) AS max_advance_days,COALESCE((booking_rules->>'minNoticeHours')::int,2) AS min_notice_hours FROM business_settings WHERE business_id=$1",[req.user.businessId]);res.json({settings:r.rows[0]||{max_advance_days:30,min_notice_hours:2}});}));
app.put('/api/settings/booking',auth,asyncRoute(async(req,res)=>{if(req.user.role!=='owner')return res.status(403).json({error:'Only salon owners can change booking settings'});const p=z.object({maxAdvanceDays:z.union([z.literal(7),z.literal(14),z.literal(30),z.literal(60),z.literal(90)])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a booking window of 7, 14, 30, 60 or 90 days'});const r=await query("INSERT INTO business_settings(business_id,booking_rules) VALUES($1,jsonb_build_object('maxAdvanceDays',$2::int,'minNoticeHours',2)) ON CONFLICT(business_id) DO UPDATE SET booking_rules=jsonb_set(COALESCE(business_settings.booking_rules,'{}'::jsonb),'{maxAdvanceDays}',to_jsonb($2::int),true) RETURNING COALESCE((booking_rules->>'maxAdvanceDays')::int,30) AS max_advance_days,COALESCE((booking_rules->>'minNoticeHours')::int,2) AS min_notice_hours",[req.user.businessId,p.data.maxAdvanceDays]);res.json({settings:r.rows[0]});}));
app.get('/api/settings/whatsapp',auth,asyncRoute(async(req,res)=>{const r=await query('SELECT whatsapp_notifications_enabled,whatsapp_reminder_24h_enabled,whatsapp_reminder_2h_enabled FROM business_settings WHERE business_id=$1',[req.user.businessId]);res.json({settings:r.rows[0]||{whatsapp_notifications_enabled:false,whatsapp_reminder_24h_enabled:true,whatsapp_reminder_2h_enabled:false},providerConfigured:isWhatsAppConfigured()});}));
app.put('/api/settings/whatsapp',auth,asyncRoute(async(req,res)=>{if(req.user.role!=='owner')return res.status(403).json({error:'Only salon owners can change notification settings'});const p=z.object({enabled:z.boolean(),reminder24hEnabled:z.boolean(),reminder2hEnabled:z.boolean()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide valid WhatsApp settings'});const r=await query('INSERT INTO business_settings(business_id,whatsapp_notifications_enabled,whatsapp_reminder_24h_enabled,whatsapp_reminder_2h_enabled) VALUES($1,$2,$3,$4) ON CONFLICT(business_id) DO UPDATE SET whatsapp_notifications_enabled=EXCLUDED.whatsapp_notifications_enabled,whatsapp_reminder_24h_enabled=EXCLUDED.whatsapp_reminder_24h_enabled,whatsapp_reminder_2h_enabled=EXCLUDED.whatsapp_reminder_2h_enabled RETURNING whatsapp_notifications_enabled,whatsapp_reminder_24h_enabled,whatsapp_reminder_2h_enabled',[req.user.businessId,p.data.enabled,p.data.reminder24hEnabled,p.data.reminder2hEnabled]);if(!p.data.enabled)await query("UPDATE notifications SET status='cancelled',last_error='WhatsApp notifications disabled by salon',updated_at=now() WHERE business_id=$1 AND channel='whatsapp' AND status='queued'",[req.user.businessId]);res.json({settings:r.rows[0],providerConfigured:isWhatsAppConfigured()});}));
app.get('/api/customer/me',asyncRoute(async(req,res)=>res.json({account:req.customerAccount})));
app.patch('/api/customer/me',asyncRoute(async(req,res)=>{const p=z.object({name:z.string().trim().min(2).max(120),phone:z.string().trim().max(30).optional(),smsNotificationsConsent:z.boolean(),whatsappNotificationsConsent:z.boolean(),preferredNotificationChannel:z.enum(['sms','whatsapp'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide valid profile and notification preferences'});const phone=p.data.phone?normalizeCustomerPhone(p.data.phone):'';if(p.data.phone&&!phone)return res.status(400).json({error:'Enter a valid phone number'});const c=await pool.connect();try{await c.query('BEGIN');const r=await c.query('UPDATE customer_accounts SET name=$1,phone=$2,sms_notifications_consent=$3,whatsapp_notifications_consent=$4,preferred_notification_channel=$5,updated_at=now() WHERE id=$6 RETURNING id,email,name,phone,sms_notifications_consent,whatsapp_notifications_consent,preferred_notification_channel',[p.data.name,phone,p.data.smsNotificationsConsent,p.data.whatsappNotificationsConsent,p.data.preferredNotificationChannel,req.customerAccount.id]);await c.query(`UPDATE customers customer SET name=$1,phone=COALESCE(NULLIF($2,''),customer.phone),sms_notifications_consent=$3,whatsapp_notifications_consent=$4,preferred_notification_channel=$5,updated_at=now() FROM customer_account_links link WHERE link.customer_account_id=$6 AND link.customer_id=customer.id AND link.business_id=customer.business_id`,[p.data.name,phone,p.data.smsNotificationsConsent,p.data.whatsappNotificationsConsent,p.data.preferredNotificationChannel,req.customerAccount.id]);await c.query(`UPDATE notifications n SET status='cancelled',last_error='Customer updated notification consent or preferred channel',updated_at=now() FROM appointments a JOIN customer_account_links link ON link.customer_id=a.customer_id AND link.business_id=a.business_id WHERE n.appointment_id=a.id AND n.business_id=a.business_id AND link.customer_account_id=$1 AND n.status='queued' AND ((n.channel='sms' AND (NOT $2 OR $4<>'sms')) OR (n.channel='whatsapp' AND (NOT $3 OR $4<>'whatsapp')))`,[req.customerAccount.id,p.data.smsNotificationsConsent,p.data.whatsappNotificationsConsent,p.data.preferredNotificationChannel]);await c.query('COMMIT');res.json({account:r.rows[0]});}catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}}));
app.get('/api/customer/appointments',asyncRoute(async(req,res)=>{const r=await query(`SELECT a.id,a.reference,a.starts_at,a.ends_at,a.status,s.name AS service,s.duration_minutes,st.name AS staff,b.name AS business,b.slug AS business_slug,b.timezone
  FROM customer_account_links l JOIN appointments a ON a.customer_id=l.customer_id AND a.business_id=l.business_id
  JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN staff st ON st.id=a.staff_id AND st.business_id=a.business_id
  JOIN businesses b ON b.id=a.business_id WHERE l.customer_account_id=$1 ORDER BY a.starts_at DESC LIMIT 200`,[req.customerAccount.id]);res.json({appointments:r.rows});}));
app.post('/api/customer/claim-booking',asyncRoute(async(req,res)=>{const p=z.object({salonSlug:z.string().min(1).max(120),reference:z.string().trim().min(6).max(32).transform(v=>v.toUpperCase())}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter the salon link and booking reference'});const c=await pool.connect();try{await c.query('BEGIN');const booking=await c.query(`SELECT a.customer_id,a.business_id FROM appointments a JOIN businesses b ON b.id=a.business_id JOIN customers customer ON customer.id=a.customer_id AND customer.business_id=a.business_id WHERE b.slug=$1 AND a.reference=$2 AND lower(customer.email)=lower($3) FOR UPDATE OF a`,[p.data.salonSlug,p.data.reference,req.managedIdentity.email]);if(!booking.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'We could not verify that booking. Check the salon, reference and verified account email.'});}try{await c.query('INSERT INTO customer_account_links(customer_account_id,business_id,customer_id) VALUES($1,$2,$3) ON CONFLICT(customer_account_id,business_id,customer_id) DO NOTHING',[req.customerAccount.id,booking.rows[0].business_id,booking.rows[0].customer_id]);}catch(error){if(error.code==='23505'){await c.query('ROLLBACK');return res.status(409).json({error:'This guest booking is already linked to another account. Contact the salon if you need help.'});}throw error;}await c.query(`UPDATE customers SET sms_notifications_consent=$1,whatsapp_notifications_consent=$2,preferred_notification_channel=$3,updated_at=now() WHERE id=$4 AND business_id=$5`,[req.customerAccount.sms_notifications_consent,req.customerAccount.whatsapp_notifications_consent,req.customerAccount.preferred_notification_channel,booking.rows[0].customer_id,booking.rows[0].business_id]);await c.query(`UPDATE notifications n SET status='cancelled',last_error='Customer linked account with no channel consent or a different preferred channel',updated_at=now() FROM appointments a WHERE n.appointment_id=a.id AND n.business_id=a.business_id AND a.customer_id=$1 AND a.business_id=$2 AND n.status='queued' AND ((n.channel='sms' AND (NOT $3 OR $5<>'sms')) OR (n.channel='whatsapp' AND (NOT $4 OR $5<>'whatsapp')))`,[booking.rows[0].customer_id,booking.rows[0].business_id,req.customerAccount.sms_notifications_consent,req.customerAccount.whatsapp_notifications_consent,req.customerAccount.preferred_notification_channel]);await c.query('COMMIT');res.status(201).json({ok:true,message:'Booking history linked to your account.'});}catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}}));
app.patch('/api/customer/appointments/:id/status',asyncRoute(async(req,res)=>{const p=z.object({status:z.literal('cancelled')}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Customers can cancel an appointment from this action'});const c=await pool.connect();try{await c.query('BEGIN');const booking=await c.query(`SELECT a.business_id,a.status,a.starts_at,COALESCE(NULLIF(bs.booking_rules->>'customerCancellationHours','')::int,24) AS cancellation_hours FROM customer_account_links l JOIN appointments a ON a.customer_id=l.customer_id AND a.business_id=l.business_id LEFT JOIN business_settings bs ON bs.business_id=a.business_id WHERE l.customer_account_id=$1 AND a.id=$2 FOR UPDATE OF a`,[req.customerAccount.id,req.params.id]);if(!booking.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}const a=booking.rows[0];if(!['pending','confirmed'].includes(a.status)||new Date(a.starts_at).getTime()-Date.now()<a.cancellation_hours*3600000){await c.query('ROLLBACK');return res.status(409).json({error:`This salon requires at least ${a.cancellation_hours} hours notice to cancel.`});}await c.query("UPDATE appointments SET status='cancelled',updated_at=now() WHERE id=$1 AND business_id=$2",[req.params.id,a.business_id]);await cancelPendingAppointmentNotifications(c,a.business_id,req.params.id);await queueAppointmentNotifications(c,{businessId:a.business_id,appointmentId:req.params.id,type:'cancelled'});await queueWhatsAppNotifications(c,{businessId:a.business_id,appointmentId:req.params.id,type:'cancelled'});await c.query('COMMIT');res.json({appointment:{id:req.params.id,status:'cancelled'}});}catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}}));
app.patch('/api/customer/appointments/:id',asyncRoute(async(req,res)=>{const p=z.object({startsAt:z.string().datetime({offset:true}),staffId:z.string().uuid().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide a valid new appointment time'});const c=await pool.connect();try{await c.query('BEGIN');const old=await c.query(`SELECT a.business_id,a.staff_id,a.service_id,a.status,a.starts_at,s.duration_minutes,b.timezone,COALESCE(NULLIF(bs.booking_rules->>'customerCancellationHours','')::int,24) AS cancellation_hours FROM customer_account_links l JOIN appointments a ON a.customer_id=l.customer_id AND a.business_id=l.business_id JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN businesses b ON b.id=a.business_id LEFT JOIN business_settings bs ON bs.business_id=a.business_id WHERE l.customer_account_id=$1 AND a.id=$2 FOR UPDATE OF a`,[req.customerAccount.id,req.params.id]);if(!old.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}const item=old.rows[0];if(!['pending','confirmed'].includes(item.status)||new Date(item.starts_at).getTime()-Date.now()<item.cancellation_hours*3600000){await c.query('ROLLBACK');return res.status(409).json({error:`This salon requires at least ${item.cancellation_hours} hours notice to reschedule.`});}const staffId=p.data.staffId||item.staff_id,start=new Date(p.data.startsAt),end=new Date(start.getTime()+item.duration_minutes*60000);try{await validateAppointmentSlot(c,{businessId:item.business_id,staffId,serviceId:item.service_id,startsAt:start,timezone:item.timezone,excludeAppointmentId:req.params.id});}catch(error){await c.query('ROLLBACK');if(error instanceof AppointmentSlotError)return res.status(error.status||409).json({error:error.message});throw error;}const updated=await c.query('UPDATE appointments SET starts_at=$1,ends_at=$2,staff_id=$3,updated_at=now() WHERE id=$4 AND business_id=$5 RETURNING id,reference,starts_at,ends_at,status',[start,end,staffId,req.params.id,item.business_id]);await cancelPendingAppointmentNotifications(c,item.business_id,req.params.id,{remindersOnly:true});if(item.status==='confirmed'){await queueAppointmentNotifications(c,{businessId:item.business_id,appointmentId:req.params.id,type:'rescheduled',startsAt:start});await queueWhatsAppNotifications(c,{businessId:item.business_id,appointmentId:req.params.id,type:'rescheduled',startsAt:start});}await c.query('COMMIT');res.json({appointment:updated.rows[0]});}catch(error){await c.query('ROLLBACK');if(error.code==='23P01')return res.status(409).json({error:'That time has just been booked. Please choose another slot'});throw error;}finally{c.release();}}));
app.get('/api/members/invitations',auth,ownerOnly,asyncRoute(async(req,res)=>{const r=await query("SELECT id,email,role,staff_id,created_at,expires_at FROM member_invitations WHERE business_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC",[req.user.businessId]);res.json({invitations:r.rows});}));
app.post('/api/members/invitations',auth,ownerOnly,asyncRoute(async(req,res)=>{const p=z.object({email:z.string().email().max(255).transform(v=>v.toLowerCase()),role:z.literal('staff'),staffId:z.string().uuid()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide a valid email, role and staff assignment'});if((p.data.role==='staff')!==Boolean(p.data.staffId))return res.status(400).json({error:'Staff invitations must be assigned to one staff profile'});const existing=await query('SELECT bm.role FROM business_members bm JOIN users u ON u.id=bm.user_id WHERE bm.business_id=$1 AND lower(u.email)=lower($2)',[req.user.businessId,p.data.email]);if(existing.rowCount)return res.status(409).json({error:'This person already has access to the salon'});if(p.data.staffId){const staff=await query('SELECT 1 FROM staff WHERE id=$1 AND business_id=$2 AND active',[p.data.staffId,req.user.businessId]);if(!staff.rowCount)return res.status(404).json({error:'Active staff profile not found in this salon'});}const rawToken=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(rawToken).digest('hex'),client=await pool.connect();try{await client.query('BEGIN');await client.query("UPDATE member_invitations SET expires_at=now() WHERE business_id=$1 AND lower(email)=lower($2) AND accepted_at IS NULL",[req.user.businessId,p.data.email]);const created=await client.query("INSERT INTO member_invitations(business_id,email,role,staff_id,token_hash,created_by_user_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days') RETURNING id,expires_at",[req.user.businessId,p.data.email,p.data.role,p.data.staffId||null,hash,req.user.id]);await client.query('COMMIT');const origin=process.env.CLIENT_URL||req.get('origin')||`${req.protocol}://${req.get('host')}`;const inviteUrl=new URL('/accept-invite',origin);inviteUrl.searchParams.set('token',rawToken);res.status(201).json({invitation:{id:created.rows[0].id,email:p.data.email,role:p.data.role,expires_at:created.rows[0].expires_at},inviteUrl:inviteUrl.toString()});}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}));
app.delete('/api/members/invitations/:id',auth,ownerOnly,asyncRoute(async(req,res)=>{const r=await query("DELETE FROM member_invitations WHERE id=$1 AND business_id=$2 AND accepted_at IS NULL RETURNING id",[req.params.id,req.user.businessId]);if(!r.rowCount)return res.status(404).json({error:'Invitation not found'});res.status(204).end();}));
app.post('/api/auth/accept-invitation',rateLimit({windowMs:15*60*1000,limit:10,standardHeaders:true,legacyHeaders:false}),managedIdentity,asyncRoute(async(req,res)=>{const p=z.object({token:z.string().min(32).max(128)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Invitation is invalid or expired'});const hash=createHash('sha256').update(p.data.token).digest('hex'),client=await pool.connect();try{await client.query('BEGIN');const invite=await client.query('SELECT id,business_id,email,role,staff_id FROM member_invitations WHERE token_hash=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>now() FOR UPDATE',[hash]);if(!invite.rowCount||invite.rows[0].email.toLowerCase()!==req.managedIdentity.email.toLowerCase()){await client.query('ROLLBACK');return res.status(400).json({error:'Invitation is invalid, expired or belongs to another email address'});}const item=invite.rows[0];let user=await client.query('SELECT id,neon_auth_user_id FROM users WHERE lower(email)=lower($1) FOR UPDATE',[item.email]);if(user.rowCount&&user.rows[0].neon_auth_user_id&&user.rows[0].neon_auth_user_id!==req.managedIdentity.sub){await client.query('ROLLBACK');return res.status(409).json({error:'This email is already connected to another GlowDesk identity'});}const userId=user.rowCount?user.rows[0].id:randomUUID();if(user.rowCount)await client.query('UPDATE users SET neon_auth_user_id=$1,name=COALESCE(NULLIF(name,\'\'),$2) WHERE id=$3',[req.managedIdentity.sub,String(req.managedIdentity.name||'Salon team member').slice(0,120),userId]);else await client.query('INSERT INTO users(id,email,password_hash,name,neon_auth_user_id) VALUES($1,$2,NULL,$3,$4)',[userId,item.email,String(req.managedIdentity.name||'Salon team member').slice(0,120),req.managedIdentity.sub]);await client.query('INSERT INTO business_members(business_id,user_id,role) VALUES($1,$2,$3)',[item.business_id,userId,item.role]);if(item.role==='staff')await client.query('INSERT INTO member_staff_assignments(business_id,user_id,staff_id) VALUES($1,$2,$3)',[item.business_id,userId,item.staff_id]);await client.query('UPDATE member_invitations SET accepted_at=now() WHERE id=$1',[item.id]);await client.query('COMMIT');res.status(201).json({ok:true,role:item.role});}catch(error){await client.query('ROLLBACK');if(error.code==='23505')return res.status(409).json({error:'The invited account or staff profile already has access'});throw error;}finally{client.release();}}));
app.get('/api/public/:slug',asyncRoute(async(req,res)=>{const r=await query('SELECT id,name,slug,description,phone,address,timezone,currency FROM businesses WHERE slug=$1',[req.params.slug]);if(!r.rowCount)return res.status(404).json({error:'Salon not found'});const [services,staff,rules]=await Promise.all([query('SELECT id,name,description,duration_minutes,price_kes FROM services WHERE business_id=$1 AND active ORDER BY name',[r.rows[0].id]),query('SELECT id,name,role FROM staff WHERE business_id=$1 AND active ORDER BY name',[r.rows[0].id]),query("SELECT COALESCE((booking_rules->>'maxAdvanceDays')::int,30) AS max_advance_days, COALESCE((booking_rules->>'minNoticeHours')::int,2) AS min_notice_hours FROM business_settings WHERE business_id=$1",[r.rows[0].id])]);const {id: _internalId,...publicBusiness}=r.rows[0];res.json({business:publicBusiness,bookingRules:rules.rows[0]||{max_advance_days:30,min_notice_hours:2},services:services.rows,staff:staff.rows});}));
app.get('/api/public/:slug/availability',asyncRoute(async(req,res)=>{const p=z.object({date:isoDate,serviceId:z.string().uuid(),staffId:z.string().uuid()}).safeParse(req.query);if(!p.success)return res.status(400).json({error:'Choose a valid date, service and professional'});const bounds=await query("SELECT b.timezone,COALESCE((bs.booking_rules->>'maxAdvanceDays')::int,30) AS max_days,COALESCE((bs.booking_rules->>'minNoticeHours')::int,2) AS min_notice_hours,(now() AT TIME ZONE b.timezone)::date AS today FROM businesses b LEFT JOIN business_settings bs ON bs.business_id=b.id WHERE b.slug=$1",[req.params.slug]);if(!bounds.rowCount)return res.status(404).json({error:'Salon not found'});const limitDate=await query('SELECT $1::date<=($2::date+$3::int) AS allowed',[p.data.date,bounds.rows[0].today,bounds.rows[0].max_days]);if(!limitDate.rows[0].allowed)return res.status(400).json({error:`This salon accepts bookings up to ${bounds.rows[0].max_days} days in advance.`,unavailableReason:`This salon accepts bookings up to ${bounds.rows[0].max_days} days in advance.`,slots:[]});if(p.data.date<bounds.rows[0].today)return res.status(400).json({error:'Past dates are unavailable.',unavailableReason:'Past dates are unavailable.',slots:[]});const r=await query("WITH biz AS (SELECT id,timezone FROM businesses WHERE slug=$1), svc AS (SELECT sv.duration_minutes,sv.business_id FROM services sv JOIN staff_services ss ON ss.service_id=sv.id AND ss.business_id=sv.business_id JOIN staff st ON st.id=ss.staff_id AND st.business_id=ss.business_id AND st.active WHERE sv.id=$3 AND ss.staff_id=$4 AND sv.active), sched AS (SELECT ( $2::date + sc.start_time ) AT TIME ZONE biz.timezone AS opens, ($2::date + sc.end_time) AT TIME ZONE biz.timezone AS closes,biz.id,biz.timezone,svc.duration_minutes FROM biz JOIN svc ON svc.business_id=biz.id JOIN staff_schedules sc ON sc.business_id=biz.id AND sc.staff_id=$4 AND sc.weekday=EXTRACT(DOW FROM $2::date)::int AND sc.active), slots AS (SELECT generate_series(opens,closes-(duration_minutes||' minutes')::interval,interval '15 minutes') AS starts_at,id,timezone,duration_minutes FROM sched) SELECT slots.starts_at,slots.starts_at+(slots.duration_minutes||' minutes')::interval AS ends_at FROM slots WHERE slots.starts_at>now()+($5::text||' hours')::interval AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.business_id=slots.id AND a.staff_id=$4 AND a.status IN ('pending','confirmed') AND a.starts_at<slots.starts_at+(slots.duration_minutes||' minutes')::interval AND a.ends_at>slots.starts_at) AND NOT EXISTS (SELECT 1 FROM staff_breaks br WHERE br.business_id=slots.id AND br.staff_id=$4 AND br.weekday=EXTRACT(DOW FROM $2::date)::int AND br.start_time < ((slots.starts_at+(slots.duration_minutes||' minutes')::interval) AT TIME ZONE slots.timezone)::time AND br.end_time > (slots.starts_at AT TIME ZONE slots.timezone)::time) ORDER BY slots.starts_at",[req.params.slug,p.data.date,p.data.serviceId,p.data.staffId,bounds.rows[0].min_notice_hours]);res.json({slots:r.rows});}));
app.post('/api/public/:slug/appointments',rateLimit({windowMs:15*60*1000,limit:10,standardHeaders:true,legacyHeaders:false}),asyncRoute(async(req,res)=>{
  const parsed=z.object({serviceId:z.string().uuid(),staffId:z.string().uuid(),startsAt:z.string().datetime({offset:true}),customer:z.object({name:z.string().trim().min(2).max(120),phone:z.string().trim().min(7).max(30),whatsappPhone:z.string().trim().max(30).optional().or(z.literal('')),email:z.string().email().max(255).optional().or(z.literal(''))}),smsNotificationsConsent:z.boolean().default(false),whatsappNotificationsConsent:z.boolean().default(false),preferredNotificationChannel:z.enum(['sms','whatsapp']).default('sms'),notes:z.string().max(500).optional()}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:parsed.error.issues[0].message});
  const customerPhone=normalizeCustomerPhone(parsed.data.customer.phone);if(!customerPhone)return res.status(400).json({error:'Enter a valid phone number'});const whatsappPhone=parsed.data.customer.whatsappPhone?normalizeCustomerPhone(parsed.data.customer.whatsappPhone):customerPhone;if(parsed.data.customer.whatsappPhone&&!whatsappPhone)return res.status(400).json({error:'Enter a valid WhatsApp number'});
  const startsAt=new Date(parsed.data.startsAt);if(startsAt<=new Date())return res.status(400).json({error:'Choose a future appointment time'});
  const b=await query('SELECT id,timezone FROM businesses WHERE slug=$1',[req.params.slug]);if(!b.rowCount)return res.status(404).json({error:'Salon not found'});const businessId=b.rows[0].id;
  const client=await pool.connect();try{await client.query('BEGIN');const {end}=await validateAppointmentSlot(client,{businessId,staffId:parsed.data.staffId,serviceId:parsed.data.serviceId,startsAt,timezone:b.rows[0].timezone});
    const customerInput={...parsed.data.customer,phone:customerPhone,whatsappPhone,smsNotificationsConsent:parsed.data.smsNotificationsConsent,whatsappNotificationsConsent:parsed.data.whatsappNotificationsConsent,preferredNotificationChannel:parsed.data.preferredNotificationChannel};await lockCustomerPhone(client,businessId,customerPhone);const resolved=await findOrCreateCustomer(client,businessId,customerPhone,customerInput);await client.query(`UPDATE notifications n SET status='cancelled',last_error='Customer consent or preferred channel changed',updated_at=now() WHERE n.business_id=$1 AND n.status='queued' AND n.appointment_id IN (SELECT id FROM appointments WHERE business_id=$1 AND customer_id=$2) AND ((n.channel='sms' AND (NOT $3 OR $5<>'sms')) OR (n.channel='whatsapp' AND (NOT $4 OR $5<>'whatsapp')))`,[businessId,resolved.customer.id,parsed.data.smsNotificationsConsent,parsed.data.whatsappNotificationsConsent,parsed.data.preferredNotificationChannel]);const a=await client.query("INSERT INTO appointments(business_id,customer_id,staff_id,service_id,starts_at,ends_at,status,notes) VALUES($1,$2,$3,$4,$5,$6,'pending',$7) RETURNING reference,starts_at,ends_at,status",[businessId,resolved.customer.id,parsed.data.staffId,parsed.data.serviceId,startsAt,end,parsed.data.notes||'']);await client.query('COMMIT');res.status(201).json({appointment:a.rows[0]});
  }catch(error){await client.query('ROLLBACK');if(error.code==='23P01')return res.status(409).json({error:'That time has just been booked. Please choose another slot'});if(error instanceof CustomerPhoneConflict||error instanceof AppointmentSlotError)return res.status(error.status||409).json({error:error.message});throw error;}finally{client.release();}
}));
app.post('/api/appointments',auth,asyncRoute(async(req,res)=>{
  if(req.user.role!=='owner')return res.status(403).json({error:'Only salon owners can create appointments'});
  const parsed=z.object({customerId:z.string().uuid(),serviceId:z.string().uuid(),staffId:z.string().uuid(),startsAt:z.string().datetime({offset:true}),notes:z.string().max(500).optional()}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'Choose a customer, service, professional and valid time'});
  const startsAt=new Date(parsed.data.startsAt);if(startsAt<=new Date())return res.status(400).json({error:'Choose a future appointment time'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const customer=await client.query('SELECT id FROM customers WHERE id=$1 AND business_id=$2 FOR KEY SHARE',[parsed.data.customerId,req.user.businessId]);
    if(!customer.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Customer not found'});}
    const business=await client.query('SELECT timezone FROM businesses WHERE id=$1',[req.user.businessId]);
    const {end}=await validateAppointmentSlot(client,{businessId:req.user.businessId,staffId:parsed.data.staffId,serviceId:parsed.data.serviceId,startsAt,timezone:business.rows[0].timezone});
    const appointment=await client.query("INSERT INTO appointments(business_id,customer_id,staff_id,service_id,starts_at,ends_at,status,notes,confirmed_at,confirmed_by_user_id) VALUES($1,$2,$3,$4,$5,$6,'confirmed',$7,now(),$8) RETURNING id,reference,starts_at,ends_at,status",[req.user.businessId,parsed.data.customerId,parsed.data.staffId,parsed.data.serviceId,startsAt,end,parsed.data.notes||'',req.user.id]);
    await queueAppointmentNotifications(client,{businessId:req.user.businessId,appointmentId:appointment.rows[0].id,type:'confirmation'});await queueWhatsAppNotifications(client,{businessId:req.user.businessId,appointmentId:appointment.rows[0].id,type:'confirmation'});
    await client.query('COMMIT');res.status(201).json({appointment:appointment.rows[0]});
  }catch(error){await client.query('ROLLBACK');if(error instanceof AppointmentSlotError||error.code==='23P01')return res.status(409).json({error:error.message});throw error;}finally{client.release();}
}));
app.get('/api/services',auth,asyncRoute(async(req,res)=>{const r=await query('SELECT id,name,description,duration_minutes,price_kes FROM services WHERE business_id=$1 AND active ORDER BY name',[req.user.businessId]);res.json({services:r.rows});}));
const serviceSchema=z.object({name:z.string().trim().min(2).max(120),description:z.string().max(1000).optional().default(''),durationMinutes:z.number().int().min(5).max(600),priceKes:z.number().int().min(0)});
app.post('/api/services',auth,asyncRoute(async(req,res)=>{const p=serviceSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0].message});const r=await query('INSERT INTO services(business_id,name,description,duration_minutes,price_kes) VALUES($1,$2,$3,$4,$5) RETURNING id,name,description,duration_minutes,price_kes',[req.user.businessId,p.data.name,p.data.description,p.data.durationMinutes,p.data.priceKes]);res.status(201).json({service:r.rows[0]});}));
app.patch('/api/services/:id',auth,asyncRoute(async(req,res)=>{const p=serviceSchema.partial().safeParse(req.body);if(!p.success||!Object.keys(p.data||{}).length)return res.status(400).json({error:p.success?'Provide fields to update':p.error.issues[0].message});const keys={name:'name',description:'description',durationMinutes:'duration_minutes',priceKes:'price_kes'},sets=[],vals=[];for(const [key,col] of Object.entries(keys))if(p.data[key]!==undefined){vals.push(p.data[key]);sets.push(`${col}=$${vals.length}`);}vals.push(req.params.id,req.user.businessId);const r=await query(`UPDATE services SET ${sets.join(',')} WHERE id=$${vals.length-1} AND business_id=$${vals.length} RETURNING id,name,description,duration_minutes,price_kes`,vals);if(!r.rowCount)return res.status(404).json({error:'Service not found'});res.json({service:r.rows[0]});}));
app.delete('/api/services/:id',auth,asyncRoute(async(req,res)=>{const r=await query('UPDATE services SET active=false WHERE id=$1 AND business_id=$2 RETURNING id',[req.params.id,req.user.businessId]);if(!r.rowCount)return res.status(404).json({error:'Service not found'});res.status(204).end();}));
app.get('/api/staff',auth,asyncRoute(async(req,res)=>{const r=await query('SELECT st.id,st.name,st.role,st.active,COALESCE((SELECT json_agg(json_build_object(\'weekday\',sc.weekday,\'startTime\',to_char(sc.start_time,\'HH24:MI\'),\'endTime\',to_char(sc.end_time,\'HH24:MI\')) ORDER BY sc.weekday) FROM staff_schedules sc WHERE sc.staff_id=st.id AND sc.business_id=st.business_id AND sc.active),\'[]\'::json) AS schedules,COALESCE((SELECT json_agg(json_build_object(\'id\',sv.id,\'name\',sv.name)) FROM staff_services ss JOIN services sv ON sv.id=ss.service_id AND sv.business_id=ss.business_id WHERE ss.staff_id=st.id AND ss.business_id=st.business_id AND sv.active),\'[]\'::json) AS services FROM staff st WHERE st.business_id=$1 ORDER BY st.name',[req.user.businessId]);res.json({staff:r.rows});}));
app.post('/api/staff',auth,asyncRoute(async(req,res)=>{const p=z.object({name:z.string().trim().min(2).max(120),role:z.string().trim().min(2).max(80).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0].message});const r=await query('INSERT INTO staff(business_id,name,role) VALUES($1,$2,$3) RETURNING id,name,role,active',[req.user.businessId,p.data.name,p.data.role||'Stylist']);res.status(201).json({staff:r.rows[0]});}));
app.patch('/api/staff/:id',auth,asyncRoute(async(req,res)=>{const p=z.object({name:z.string().trim().min(2).max(120).optional(),role:z.string().trim().min(2).max(80).optional(),active:z.boolean().optional()}).refine(x=>Object.keys(x).length>0).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide valid staff details'});const f={name:'name',role:'role',active:'active'},sets=[],v=[];for(const[k,col]of Object.entries(f))if(p.data[k]!==undefined){v.push(p.data[k]);sets.push(`${col}=$${v.length}`);}v.push(req.params.id,req.user.businessId);const r=await query(`UPDATE staff SET ${sets.join(',')} WHERE id=$${v.length-1} AND business_id=$${v.length} RETURNING id,name,role,active`,v);if(!r.rowCount)return res.status(404).json({error:'Staff member not found'});res.json({staff:r.rows[0]});}));
app.put('/api/staff/:id/schedule',auth,asyncRoute(async(req,res)=>{const p=z.object({schedules:z.array(z.object({weekday:z.number().int().min(0).max(6),startTime:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),endTime:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)})).max(7)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide valid weekly schedules'});const seen=new Set();for(const s of p.data.schedules){if(seen.has(s.weekday))return res.status(400).json({error:'Only one schedule per weekday is supported'});seen.add(s.weekday);if(s.endTime<=s.startTime)return res.status(400).json({error:'End time must be after start time'});}const c=await pool.connect();try{await c.query('BEGIN');const staff=await c.query('SELECT id FROM staff WHERE id=$1 AND business_id=$2 FOR UPDATE',[req.params.id,req.user.businessId]);if(!staff.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Staff member not found'});}await c.query('DELETE FROM staff_schedules WHERE staff_id=$1 AND business_id=$2',[req.params.id,req.user.businessId]);for(const s of p.data.schedules)await c.query('INSERT INTO staff_schedules(business_id,staff_id,weekday,start_time,end_time) VALUES($1,$2,$3,$4,$5)',[req.user.businessId,req.params.id,s.weekday,s.startTime,s.endTime]);await c.query('COMMIT');res.json({ok:true});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}));
app.post('/api/staff/:id/services/:serviceId',auth,asyncRoute(async(req,res)=>{const r=await query('INSERT INTO staff_services(business_id,staff_id,service_id) SELECT $1,st.id,sv.id FROM staff st JOIN services sv ON sv.business_id=st.business_id WHERE st.id=$2 AND sv.id=$3 AND st.business_id=$1 ON CONFLICT DO NOTHING RETURNING staff_id',[req.user.businessId,req.params.id,req.params.serviceId]);if(!r.rowCount)return res.status(404).json({error:'Staff member or service not found'});res.status(201).json({ok:true});}));
app.delete('/api/staff/:id/services/:serviceId',auth,asyncRoute(async(req,res)=>{const r=await query('DELETE FROM staff_services WHERE business_id=$1 AND staff_id=$2 AND service_id=$3 RETURNING staff_id',[req.user.businessId,req.params.id,req.params.serviceId]);if(!r.rowCount)return res.status(404).json({error:'Assignment not found'});res.status(204).end();}));
app.get('/api/customers',auth,asyncRoute(async(req,res)=>{const raw=String(req.query.q||'').slice(0,80),term=`%${raw}%`,normalized=normalizeCustomerPhone(raw);const r=normalized?await query(`SELECT id,name,phone,email,notes,created_at FROM customers WHERE business_id=$1 AND (name ILIKE $2 OR phone ILIKE $2 OR COALESCE(email,'') ILIKE $2 OR regexp_replace(phone,'[^0-9]','','g')=ANY($3::text[])) ORDER BY name LIMIT 200`,[req.user.businessId,term,customerPhoneAliases(normalized)]):await query('SELECT id,name,phone,email,notes,created_at FROM customers WHERE business_id=$1 AND (name ILIKE $2 OR phone ILIKE $2 OR COALESCE(email,\'\') ILIKE $2) ORDER BY name LIMIT 200',[req.user.businessId,term]);res.json({customers:r.rows});}));
app.post('/api/customers',auth,asyncRoute(async(req,res)=>{
  const p=z.object({name:z.string().trim().min(2).max(120),phone:z.string().trim().min(7).max(30),email:z.string().email().max(255).optional().or(z.literal('')),notes:z.string().max(2000).optional()}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:p.error.issues[0].message});
  const phone=normalizeCustomerPhone(p.data.phone);if(!phone)return res.status(400).json({error:'Enter a valid phone number'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await lockCustomerPhone(client,req.user.businessId,phone);
    const resolved=await findOrCreateCustomer(client,req.user.businessId,phone,{...p.data,phone});
    await client.query('COMMIT');res.status(resolved.created?201:200).json({customer:resolved.customer});
  }catch(error){await client.query('ROLLBACK');if(error instanceof CustomerPhoneConflict)return res.status(409).json({error:error.message});if(error.code==='23505')return res.status(409).json({error:'A customer with that phone number already exists'});throw error;}finally{client.release();}
}));
app.get('/api/customers/:id',auth,asyncRoute(async(req,res)=>{const c=await query('SELECT id,name,phone,email,notes,created_at FROM customers WHERE id=$1 AND business_id=$2',[req.params.id,req.user.businessId]);if(!c.rowCount)return res.status(404).json({error:'Customer not found'});const a=await query('SELECT a.id,a.reference,a.starts_at,a.ends_at,a.status,s.name AS service,st.name AS staff FROM appointments a JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN staff st ON st.id=a.staff_id AND st.business_id=a.business_id WHERE a.customer_id=$1 AND a.business_id=$2 ORDER BY a.starts_at DESC LIMIT 100',[req.params.id,req.user.businessId]);res.json({customer:c.rows[0],appointments:a.rows});}));
app.patch('/api/customers/:id',auth,asyncRoute(async(req,res)=>{
  const p=z.object({name:z.string().trim().min(2).max(120).optional(),phone:z.string().trim().min(7).max(30).optional(),email:z.string().email().max(255).optional().or(z.literal('')),notes:z.string().max(2000).optional()}).refine(x=>Object.keys(x).length>0).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide valid customer details'});
  if(p.data.phone!==undefined){p.data.phone=normalizeCustomerPhone(p.data.phone);if(!p.data.phone)return res.status(400).json({error:'Enter a valid phone number'});}
  const fields={name:'name',phone:'phone',email:'email',notes:'notes'},sets=[],v=[];
  for(const [k,col] of Object.entries(fields))if(p.data[k]!==undefined){v.push(p.data[k]||null);sets.push(`${col}=$${v.length}`);}
  v.push(req.params.id,req.user.businessId);
  if(p.data.phone===undefined){try{const r=await query(`UPDATE customers SET ${sets.join(',')},updated_at=now() WHERE id=$${v.length-1} AND business_id=$${v.length} RETURNING id,name,phone,email,notes,created_at`,v);if(!r.rowCount)return res.status(404).json({error:'Customer not found'});return res.json({customer:r.rows[0]});}catch(e){if(e.code==='23505')return res.status(409).json({error:'A customer with that phone number already exists'});throw e;}}
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await lockCustomerPhone(client,req.user.businessId,p.data.phone);
    const matches=await client.query(`SELECT id FROM customers WHERE business_id=$1 AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY($2::text[]) ORDER BY created_at,id FOR UPDATE`,[req.user.businessId,customerPhoneAliases(p.data.phone)]);
    if(matches.rowCount>1||matches.rows.some(row=>row.id!==req.params.id)){await client.query('ROLLBACK');return res.status(409).json({error:'A customer with that phone number already exists'});}
    const r=await client.query(`UPDATE customers SET ${sets.join(',')},updated_at=now() WHERE id=$${v.length-1} AND business_id=$${v.length} RETURNING id,name,phone,email,notes,created_at`,v);
    if(!r.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Customer not found'});}
    await client.query('COMMIT');return res.json({customer:r.rows[0]});
  }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'A customer with that phone number already exists'});throw e;}finally{client.release();}
}));
app.get('/api/appointments',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({view:z.enum(['all','today','upcoming','past']).default('upcoming'),status:z.enum(['pending','confirmed','completed','cancelled','no_show']).optional(),staffId:z.string().uuid().optional(),from:isoDate.optional(),to:isoDate.optional(),limit:z.coerce.number().int().min(1).max(100).default(50),cursor:z.string().max(256).optional()}).safeParse(req.query);
  if(!parsed.success)return res.status(400).json({error:'Provide valid appointment filters'});
  const filters=parsed.data;if(filters.from&&filters.to&&filters.from>filters.to)return res.status(400).json({error:'The end date must be on or after the start date'});
  let cursor=null;
  if(filters.cursor){try{cursor=JSON.parse(Buffer.from(filters.cursor,'base64url').toString('utf8'));if(!cursor||typeof cursor.startsAt!=='string'||!Number.isFinite(Date.parse(cursor.startsAt))||!z.string().uuid().safeParse(cursor.id).success)throw new Error('invalid cursor');}catch{return res.status(400).json({error:'Invalid appointment page cursor'});}}
  const direction=filters.view==='past'||filters.view==='all'?'DESC':'ASC';
  const cursorOperator=direction==='DESC'?'<':'>';
  const viewSql={all:'TRUE',today:"a.starts_at >= date_trunc('day',now() AT TIME ZONE b.timezone) AT TIME ZONE b.timezone AND a.starts_at < (date_trunc('day',now() AT TIME ZONE b.timezone)+interval '1 day') AT TIME ZONE b.timezone",upcoming:'a.starts_at>=now()',past:'a.starts_at<now()'}[filters.view];
  const result=await query(`SELECT a.id,a.reference,a.starts_at,a.ends_at,a.status,a.notes,c.name AS customer,c.phone,s.name AS service,s.price_kes,a.actual_amount_paid_kes,st.name AS staff,n.status AS notification_status,n.notification_type AS notification_type,n.channel AS notification_channel
    FROM appointments a JOIN businesses b ON b.id=a.business_id
    JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id
    JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id
    JOIN staff st ON st.id=a.staff_id AND st.business_id=a.business_id
    LEFT JOIN LATERAL (SELECT n.status,n.notification_type,n.channel FROM notifications n WHERE n.appointment_id=a.id AND n.business_id=a.business_id ORDER BY CASE WHEN n.status IN ('queued','sending','sent','failed') THEN 0 ELSE 1 END,CASE WHEN n.channel=c.preferred_notification_channel THEN 0 ELSE 1 END,n.created_at DESC LIMIT 1) n ON true
    WHERE a.business_id=$1 AND (${viewSql})
      AND ($2::text IS NULL OR a.status=$2) AND ($3::uuid IS NULL OR a.staff_id=$3)
      AND ($4::date IS NULL OR a.starts_at >= ($4::date::timestamp AT TIME ZONE b.timezone))
      AND ($5::date IS NULL OR a.starts_at < (($5::date+1)::timestamp AT TIME ZONE b.timezone))
      AND ($6::timestamptz IS NULL OR (a.starts_at,a.id) ${cursorOperator} ($6::timestamptz,$7::uuid))
      AND ($9::uuid IS NULL OR a.staff_id=$9)
    ORDER BY a.starts_at ${direction},a.id ${direction} LIMIT $8`,[req.user.businessId,filters.status||null,req.user.role==='staff'?null:(filters.staffId||null),filters.from||null,filters.to||null,cursor?.startsAt||null,cursor?.id||null,filters.limit+1,req.user.role==='staff'?req.user.staff_id:null]);
  const hasMore=result.rows.length>filters.limit;const appointments=result.rows.slice(0,filters.limit);const last=appointments.at(-1);
  const nextCursor=hasMore&&last?Buffer.from(JSON.stringify({startsAt:last.starts_at,id:last.id})).toString('base64url'):null;
  if(req.user.role==='staff')for(const appointment of appointments){delete appointment.price_kes;delete appointment.actual_amount_paid_kes;delete appointment.notification_status;delete appointment.notification_type;delete appointment.notification_channel;}
  res.json({appointments,hasMore,nextCursor});
}));
app.get('/api/appointments/:id',auth,asyncRoute(async(req,res)=>{const r=await query('SELECT a.id,a.reference,a.starts_at,a.ends_at,a.status,a.notes,a.confirmed_at,a.confirmed_by_user_id,a.completed_at,a.completed_by_user_id,a.actual_amount_paid_kes,c.id AS customer_id,c.name AS customer,c.phone,c.email,s.id AS service_id,s.name AS service,s.price_kes,s.duration_minutes,st.id AS staff_id,st.name AS staff FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN staff st ON st.id=a.staff_id AND st.business_id=a.business_id WHERE a.id=$1 AND a.business_id=$2',[req.params.id,req.user.businessId]);if(!r.rowCount)return res.status(404).json({error:'Appointment not found'});const appointment=r.rows[0];if(req.user.role==='staff'){for(const key of ['actual_amount_paid_kes','price_kes','customer_id','email','confirmed_by_user_id','completed_by_user_id'])delete appointment[key];}res.json({appointment});}));
app.get('/api/appointments/:id/notifications',auth,asyncRoute(async(req,res)=>{const exists=await query('SELECT 1 FROM appointments WHERE id=$1 AND business_id=$2',[req.params.id,req.user.businessId]);if(!exists.rowCount)return res.status(404).json({error:'Appointment not found'});const r=await query("SELECT id,channel,notification_type,status,delivery_status,scheduled_at,sent_at,attempt_count,last_error,created_at,payload->>'providerReference' AS provider_reference FROM notifications WHERE appointment_id=$1 AND business_id=$2 ORDER BY created_at DESC",[req.params.id,req.user.businessId]);res.json({notifications:r.rows});}));
app.patch('/api/appointments/:id/status',auth,asyncRoute(async(req,res)=>{const parsed=z.object({status:z.enum(['pending','confirmed','completed','cancelled','no_show']),actualAmountPaidKes:z.number().int().min(0).optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Invalid appointment status or amount'});if(req.user.role==='staff'&&parsed.data.actualAmountPaidKes!==undefined)return res.status(403).json({error:'Staff cannot update payment amounts'});const transitions={pending:['confirmed','cancelled'],confirmed:['completed','cancelled','no_show'],completed:[],cancelled:[],no_show:[]};const c=await pool.connect();try{await c.query('BEGIN');const current=await c.query('SELECT status,starts_at,staff_id FROM appointments WHERE id=$1 AND business_id=$2 FOR UPDATE',[req.params.id,req.user.businessId]);if(!current.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}if(req.user.role==='staff'&&current.rows[0].staff_id!==req.user.staff_id){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}if(!transitions[current.rows[0].status].includes(parsed.data.status)){await c.query('ROLLBACK');return res.status(409).json({error:`Cannot change an appointment from ${current.rows[0].status} to ${parsed.data.status}`});}if(parsed.data.status==='no_show'&&new Date(current.rows[0].starts_at)>new Date()){await c.query('ROLLBACK');return res.status(409).json({error:'An appointment can only be marked no-show after its start time'});}const id=req.params.id,bid=req.user.businessId,uid=req.user.id;const r=await c.query(`UPDATE appointments SET status=$1,updated_at=now(),confirmed_at=CASE WHEN $1='confirmed' THEN now() ELSE confirmed_at END,confirmed_by_user_id=CASE WHEN $1='confirmed' THEN $4 ELSE confirmed_by_user_id END,completed_at=CASE WHEN $1='completed' THEN now() ELSE completed_at END,completed_by_user_id=CASE WHEN $1='completed' THEN $4 ELSE completed_by_user_id END,actual_amount_paid_kes=CASE WHEN $1='completed' AND $5::int IS NOT NULL THEN $5 ELSE actual_amount_paid_kes END WHERE id=$2 AND business_id=$3 RETURNING id,status,actual_amount_paid_kes`,[parsed.data.status,id,bid,uid,parsed.data.actualAmountPaidKes??null]);if(parsed.data.status==='confirmed'){await queueAppointmentNotifications(c,{businessId:bid,appointmentId:id,type:'confirmation'});await queueWhatsAppNotifications(c,{businessId:bid,appointmentId:id,type:'confirmation'});}if(parsed.data.status==='completed')await queueWhatsAppNotifications(c,{businessId:bid,appointmentId:id,type:'thank_you'});if(['cancelled','no_show'].includes(parsed.data.status)){await cancelPendingAppointmentNotifications(c,bid,id);if(parsed.data.status==='cancelled'){await queueAppointmentNotifications(c,{businessId:bid,appointmentId:id,type:'cancelled'});await queueWhatsAppNotifications(c,{businessId:bid,appointmentId:id,type:'cancelled'});}}await c.query('COMMIT');const appointment=r.rows[0];if(req.user.role==='staff')delete appointment.actual_amount_paid_kes;res.json({appointment});}catch(e){await c.query('ROLLBACK');if(e.code==='23P01')return res.status(409).json({error:'That status change would overlap another booking'});throw e;}finally{c.release();}}));
app.get('/api/dashboard/stats',auth,asyncRoute(async(req,res)=>{const r=await query("SELECT (SELECT count(*) FROM appointments a WHERE a.business_id=b.id AND a.starts_at >= date_trunc('day',now() AT TIME ZONE b.timezone) AT TIME ZONE b.timezone AND a.starts_at < (date_trunc('day',now() AT TIME ZONE b.timezone)+interval '1 day') AT TIME ZONE b.timezone AND a.status <> 'cancelled')::int AS appointments_today,(SELECT COALESCE(sum(s.price_kes),0) FROM appointments a JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id WHERE a.business_id=b.id AND a.starts_at > now() AND a.starts_at < ((date_trunc('day',now() AT TIME ZONE b.timezone)+interval '7 days') AT TIME ZONE b.timezone) AND a.status='confirmed')::int AS expected_revenue,(SELECT count(*) FROM customers WHERE business_id=b.id AND created_at >= now()-interval '7 days')::int AS new_customers,(SELECT count(*) FROM customers WHERE business_id=b.id)::int AS total_customers,(SELECT count(*) FROM appointments WHERE business_id=b.id AND starts_at>now() AND starts_at<((date_trunc('day',now() AT TIME ZONE b.timezone)+interval '7 days') AT TIME ZONE b.timezone) AND status IN ('pending','confirmed'))::int AS upcoming_appointments,(SELECT count(*) FROM appointments WHERE business_id=b.id AND completed_at >= date_trunc('day',now() AT TIME ZONE b.timezone) AT TIME ZONE b.timezone AND completed_at < (date_trunc('day',now() AT TIME ZONE b.timezone)+interval '1 day') AT TIME ZONE b.timezone AND status='completed')::int AS completed_today FROM businesses b WHERE b.id=$1",[req.user.businessId]);const activity=await query("SELECT a.id,a.reference,a.status,a.created_at,c.name AS customer,s.name AS service FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id WHERE a.business_id=$1 ORDER BY a.created_at DESC LIMIT 6",[req.user.businessId]);res.json({stats:r.rows[0],activity:activity.rows});}));
app.get('/api/dashboard/analytics',auth,asyncRoute(async(req,res)=>{const period=normalizeAnalyticsPeriod(String(req.query.period||'7d'));const result=await query(dashboardAnalyticsSql,[req.user.businessId,period]);res.json({period,...(result.rows[0]||{start_day:null,end_day:null,days:[],popular_services:[]})});}));
app.patch('/api/appointments/:id',auth,asyncRoute(async(req,res)=>{const p=z.object({startsAt:z.string().datetime({offset:true}),staffId:z.string().uuid().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Provide a valid new appointment time'});if(req.user.role==='staff'&&p.data.staffId&&p.data.staffId!==req.user.staff_id)return res.status(403).json({error:'Staff can only reschedule their own assigned appointments'});const c=await pool.connect();try{await c.query('BEGIN');const old=await c.query('SELECT a.staff_id,a.service_id,a.status,s.duration_minutes,b.timezone FROM appointments a JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN businesses b ON b.id=a.business_id WHERE a.id=$1 AND a.business_id=$2 FOR UPDATE OF a',[req.params.id,req.user.businessId]);if(!old.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}if(req.user.role==='staff'&&old.rows[0].staff_id!==req.user.staff_id){await c.query('ROLLBACK');return res.status(404).json({error:'Appointment not found'});}if(['cancelled','completed','no_show'].includes(old.rows[0].status)){await c.query('ROLLBACK');return res.status(409).json({error:'This appointment can no longer be rescheduled'});}const staffId=p.data.staffId||old.rows[0].staff_id,start=new Date(p.data.startsAt),end=new Date(start.getTime()+old.rows[0].duration_minutes*60000);if(start<=new Date()){await c.query('ROLLBACK');return res.status(400).json({error:'Choose a future appointment time'});}try{await validateAppointmentSlot(c,{businessId:req.user.businessId,staffId,serviceId:old.rows[0].service_id,startsAt:start,timezone:old.rows[0].timezone,excludeAppointmentId:req.params.id});}catch(err){await c.query('ROLLBACK');if(err instanceof AppointmentSlotError)return res.status(err.status||409).json({error:err.message});throw err;}const r=await c.query('UPDATE appointments SET starts_at=$1,ends_at=$2,staff_id=$3,updated_at=now() WHERE id=$4 AND business_id=$5 RETURNING id,reference,starts_at,ends_at,status',[start,end,staffId,req.params.id,req.user.businessId]);await cancelPendingAppointmentNotifications(c,req.user.businessId,req.params.id,{remindersOnly:true});if(r.rows[0].status==='confirmed'){await queueAppointmentNotifications(c,{businessId:req.user.businessId,appointmentId:req.params.id,type:'rescheduled',startsAt:start});await queueWhatsAppNotifications(c,{businessId:req.user.businessId,appointmentId:req.params.id,type:'rescheduled',startsAt:start});}await c.query('COMMIT');res.json({appointment:r.rows[0]});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}));
app.use((err,_req,res,_next)=>{console.error('Request failed:',err.code||err.name);const status=err.code==='23P01'?409:err.status&&err.status>=400&&err.status<500?err.status:err.message==='Origin is not allowed by CORS'?403:500;const message=err.code==='23P01'?'That time conflicts with another booking':status<500?err.message:err.message==='Origin is not allowed by CORS'?'Origin is not allowed':'Something went wrong';res.status(status).json({error:message});});
export { app, pool };
const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const port=Number(process.env.PORT||4000);
  const server=app.listen(port,'0.0.0.0',()=>console.log(`GlowDesk API listening on ${port}`));
  let closing = false;
  const notificationPollMs=Math.max(5000,Number(process.env.NOTIFICATION_POLL_INTERVAL_MS||30000));
  const notificationTimer=pool?setInterval(()=>Promise.all([processDueNotifications(pool,createSmsAdapter()),processDueWhatsAppNotifications(pool,createWhatsAppAdapter())]).catch(error=>console.error('Notification worker error:',error.code||error.name)),notificationPollMs):null;
  notificationTimer?.unref();
  if(pool)Promise.all([processDueNotifications(pool,createSmsAdapter()),processDueWhatsAppNotifications(pool,createWhatsAppAdapter())]).catch(error=>console.error('Notification worker error:',error.code||error.name));
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{
    if(closing)return; closing=true;
    if(notificationTimer)clearInterval(notificationTimer);
    server.close(()=>pool?.end().finally(()=>process.exit(0)));
    const timeout=setTimeout(()=>process.exit(1),10000); timeout.unref();
  });
}

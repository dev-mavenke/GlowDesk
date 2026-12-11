import { randomUUID } from 'node:crypto';

const retryDelayMinutes = [1, 5, 15, 60];

export async function queueAppointmentNotifications(client, { businessId, appointmentId, type, startsAt }) {
  const { rows } = await client.query(`SELECT a.starts_at,a.reference,s.name AS service_name,c.name,c.phone,c.sms_notifications_consent,c.preferred_notification_channel,
      b.name AS business_name,b.timezone,COALESCE(bs.sms_notifications_enabled,false) AS sms_enabled,
      COALESCE(bs.sms_reminder_24h_enabled,true) AS reminder_24h,
      COALESCE(bs.sms_reminder_2h_enabled,false) AS reminder_2h
    FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id
    JOIN businesses b ON b.id=a.business_id LEFT JOIN business_settings bs ON bs.business_id=b.id
    WHERE a.id=$1 AND a.business_id=$2`, [appointmentId, businessId]);
  if (!rows.length) throw new Error('Appointment not found while preparing notifications');
  const booking = rows[0];
  const reminders = ['confirmation','rescheduled'].includes(type) ? [
    ...(booking.reminder_24h ? [{ type: 'reminder_24h', offset: 24 * 60 * 60 * 1000 }] : []),
    ...(booking.reminder_2h ? [{ type: 'reminder_2h', offset: 2 * 60 * 60 * 1000 }] : []),
  ] : [];
  const reminderBatchId = randomUUID();
  const plan = type === 'confirmation' ? [{ type: 'booking_confirmation', at: new Date() }, ...reminders.map(r => ({ ...r, at: new Date(new Date(startsAt || booking.starts_at).getTime() - r.offset) }))] : type==='rescheduled' ? [{type:'appointment_update',at:new Date()},...reminders.map(r=>({...r,at:new Date(new Date(startsAt||booking.starts_at).getTime()-r.offset)}))] : type==='cancelled' ? [{type:'appointment_update',at:new Date()}] : reminders.map(r => ({ ...r, at: new Date(new Date(startsAt || booking.starts_at).getTime() - r.offset) }));
  for (const item of plan) {
    const enabled = booking.sms_enabled && booking.sms_notifications_consent && booking.preferred_notification_channel==='sms' && (item.type === 'booking_confirmation' || item.type==='appointment_update' || item.type === 'reminder_24h' && booking.reminder_24h || item.type === 'reminder_2h' && booking.reminder_2h);
    const due = ['booking_confirmation','appointment_update'].includes(item.type) || item.at > new Date();
    const state = enabled && due ? 'queued' : 'cancelled';
    const reason = !booking.sms_enabled ? 'SMS notifications are disabled by the salon' : !booking.sms_notifications_consent ? 'Customer has not consented to SMS notifications' : !due ? 'Reminder time has already passed' : null;
    const key = item.type === 'booking_confirmation' ? `sms:${appointmentId}:${item.type}` : item.type==='appointment_update' ? `sms:${appointmentId}:${item.type}:${type}:${new Date(startsAt||booking.starts_at).toISOString()}` : `sms:${appointmentId}:${item.type}:${reminderBatchId}`;
    const appointmentTime = new Intl.DateTimeFormat('en-KE',{timeZone:booking.timezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(startsAt || booking.starts_at));
    const message = item.type === 'booking_confirmation'
      ? `${booking.business_name}: your ${booking.service_name} appointment on ${appointmentTime} is confirmed. Reference ${booking.reference}.`
      : item.type==='appointment_update' ? `${booking.business_name}: your appointment ${type==='cancelled'?'has been cancelled':'has been rescheduled'} for ${appointmentTime}. Reference ${booking.reference}.`
      : `${booking.business_name}: reminder for your appointment on ${appointmentTime}.`;
    await client.query(`INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at,last_error)
      VALUES($1,$2,'sms',$3,$4::jsonb,$5,$6,$7,$8) ON CONFLICT (business_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
    [businessId, appointmentId, state, JSON.stringify({ recipient: booking.phone, message }), item.type, key, item.at, reason]);
  }
}

export async function queueWhatsAppNotifications(client, { businessId, appointmentId, type = 'confirmation', startsAt }) {
  const { rows } = await client.query(`SELECT a.reference,a.starts_at,c.name,c.whatsapp_phone,c.phone,c.whatsapp_notifications_consent,
      c.preferred_notification_channel,b.name AS business_name,b.timezone,bs.whatsapp_notifications_enabled,
      bs.whatsapp_reminder_24h_enabled,bs.whatsapp_reminder_2h_enabled,s.name AS service_name
    FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id
    JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id
    JOIN businesses b ON b.id=a.business_id LEFT JOIN business_settings bs ON bs.business_id=b.id
    WHERE a.id=$1 AND a.business_id=$2`, [appointmentId,businessId]);
  if (!rows.length) throw new Error('Appointment not found while preparing WhatsApp notifications');
  const booking=rows[0];
  if (!booking.whatsapp_notifications_enabled || !booking.whatsapp_notifications_consent || booking.preferred_notification_channel !== 'whatsapp') return;
  const moment=new Date(startsAt || booking.starts_at);
  const date=new Intl.DateTimeFormat('en-KE',{timeZone:booking.timezone,dateStyle:'medium'}).format(moment);
  const time=new Intl.DateTimeFormat('en-KE',{timeZone:booking.timezone,timeStyle:'short'}).format(moment);
  const template=type==='confirmation'?'WHATSAPP_TEMPLATE_CONFIRMATION':type==='thank_you'?'WHATSAPP_TEMPLATE_THANK_YOU':type==='cancelled'?'WHATSAPP_TEMPLATE_CANCELLATION':type==='rescheduled'?'WHATSAPP_TEMPLATE_UPDATE':'WHATSAPP_TEMPLATE_REMINDER';
  const name=process.env[template];
  if(!name) return;
  const reminders=[
    ...(booking.whatsapp_reminder_24h_enabled?[{type:'reminder_24h',at:new Date(moment.getTime()-86400000),name}]:[]),
    ...(booking.whatsapp_reminder_2h_enabled?[{type:'reminder_2h',at:new Date(moment.getTime()-7200000),name}]:[]),
  ];
  const plan=type==='confirmation' ? [{type:'booking_confirmation',at:new Date(),name},...reminders] : type==='thank_you' ? [{type:'thank_you',at:new Date(),name}] : type==='rescheduled' ? [{type:'appointment_update',at:new Date(),name},...reminders] : type==='cancelled' ? [{type:'appointment_update',at:new Date(),name}] : reminders;
  for(const item of plan){
    const due=['booking_confirmation','thank_you','appointment_update'].includes(item.type)||item.at>new Date();
    const templateName=item.type.startsWith('reminder_')?process.env.WHATSAPP_TEMPLATE_REMINDER:item.name;
    const status=due&&templateName?'queued':'cancelled';
    const key=`whatsapp:${appointmentId}:${item.type}${item.type.startsWith('reminder_')?`:${moment.toISOString()}`:item.type==='appointment_update'?`:${type}:${moment.toISOString()}`:''}`;
    const parameters=[booking.name,booking.business_name,booking.service_name,date,time,booking.reference].map(text=>({type:'text',text:String(text)}));
    await client.query(`INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at,last_error)
      VALUES($1,$2,'whatsapp',$3,$4::jsonb,$5,$6,$7,$8)
      ON CONFLICT (business_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
    [businessId,appointmentId,status,JSON.stringify({recipient:booking.whatsapp_phone||booking.phone,templateName,languageCode:process.env.WHATSAPP_TEMPLATE_LANGUAGE||'en_US',parameters}),item.type,key,item.at,!templateName?'WhatsApp template is not configured':!due?'Reminder time has already passed':null]);
  }
}

export function createWhatsAppAdapter(env=process.env,fetchImpl=fetch){
  if(!env.WHATSAPP_ACCESS_TOKEN||!env.WHATSAPP_PHONE_NUMBER_ID)return null;
  const version=env.WHATSAPP_API_VERSION||'v27.0';
  return {async send({to,templateName,languageCode='en',parameters=[]}){
    let response;
    try {
      response=await fetchImpl(`https://graph.facebook.com/${version}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{method:'POST',headers:{Authorization:`Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to:String(to).replace(/^\+/,''),type:'template',template:{name:templateName,language:{code:languageCode},components:[{type:'body',parameters}]}}),signal:AbortSignal.timeout(15000)});
    } catch(cause) {
      const causeCode=cause?.cause?.code||cause?.code;
      const preDispatchCodes=new Set(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EADDRNOTAVAIL','UND_ERR_CONNECT_TIMEOUT','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
      const definitelyNotSent=cause?.requestSent===false||cause?.deliveryOutcome==='not_sent'||preDispatchCodes.has(causeCode);
      const error=new Error(definitelyNotSent?'WhatsApp request failed before it was sent':'WhatsApp request outcome is unknown; it may have reached the provider',{cause});
      error.outcome=definitelyNotSent?'rejected':'unknown';
      error.retryable=definitelyNotSent;
      throw error;
    }
    const result=await response.json().catch(()=>({}));
    const reference=result.messages?.[0]?.id||null;
    if(!response.ok){
      const retryable=response.status===429&&!reference;
      const outcome=response.status>=500?'unknown':'rejected';
      const error=new Error(outcome==='unknown'?`WhatsApp provider returned HTTP ${response.status}; delivery outcome is unknown`:`WhatsApp provider rejected the message with HTTP ${response.status}`);
      error.outcome=outcome;error.retryable=retryable;error.providerReference=reference;throw error;
    }
    if(!reference){const error=new Error('WhatsApp response did not include a message ID; delivery outcome is unknown');error.outcome='unknown';error.retryable=false;throw error;}
    return {providerReference:reference};
  }};
}
export function isWhatsAppConfigured(env=process.env){return Boolean(env.WHATSAPP_ACCESS_TOKEN&&env.WHATSAPP_PHONE_NUMBER_ID&&env.WHATSAPP_APP_SECRET&&env.WHATSAPP_WEBHOOK_VERIFY_TOKEN&&env.WHATSAPP_TEMPLATE_CONFIRMATION&&env.WHATSAPP_TEMPLATE_REMINDER&&env.WHATSAPP_TEMPLATE_THANK_YOU&&env.WHATSAPP_TEMPLATE_CANCELLATION&&env.WHATSAPP_TEMPLATE_UPDATE);}

export async function processDueWhatsAppNotifications(pool,adapter,options={}){
  if(!adapter)return {processed:0,skipped:'whatsapp_provider_not_configured'};
  const client=await pool.connect();let rows;
  try{await client.query('BEGIN');
    await client.query("UPDATE notifications SET status='unknown',last_error='Worker stopped during WhatsApp delivery; check provider logs before retrying',updated_at=now() WHERE channel='whatsapp' AND status='sending' AND updated_at<now()-interval '10 minutes'");
    const selected=await client.query(`SELECT n.id,n.business_id,n.appointment_id,n.payload,n.attempt_count
      FROM notifications n JOIN appointments a ON a.id=n.appointment_id AND a.business_id=n.business_id
      JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id LEFT JOIN business_settings bs ON bs.business_id=n.business_id
      WHERE n.channel='whatsapp' AND n.status='queued' AND n.scheduled_at<=$1 AND bs.whatsapp_notifications_enabled
        AND c.whatsapp_notifications_consent AND c.preferred_notification_channel='whatsapp'
        AND (a.status='confirmed' OR (a.status='completed' AND n.notification_type='thank_you') OR (a.status='cancelled' AND n.notification_type='appointment_update'))
      ORDER BY n.scheduled_at,n.id LIMIT $2 FOR UPDATE OF n SKIP LOCKED`,[options.now||new Date(),options.batchSize||20]);rows=selected.rows;
    for(const row of rows)await client.query("UPDATE notifications SET status='sending',attempt_count=attempt_count+1,updated_at=now() WHERE id=$1",[row.id]);
    await client.query(`UPDATE notifications n SET status='cancelled',last_error='Appointment or WhatsApp consent is no longer eligible',updated_at=now()
      FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id LEFT JOIN business_settings bs ON bs.business_id=a.business_id
      WHERE n.appointment_id=a.id AND n.business_id=a.business_id AND n.channel='whatsapp' AND n.status='queued' AND n.scheduled_at<=$1
        AND ((a.status<>'confirmed' AND NOT (a.status='completed' AND n.notification_type='thank_you') AND NOT (a.status='cancelled' AND n.notification_type='appointment_update')) OR NOT COALESCE(bs.whatsapp_notifications_enabled,false) OR NOT c.whatsapp_notifications_consent OR c.preferred_notification_channel<>'whatsapp')`,[options.now||new Date()]);
    await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  for(const row of rows){let result,failure;try{result=await adapter.send(row.payload);}catch(error){failure=error;}const attempt=Number(row.attempt_count)+1;
    if(!failure)await pool.query("UPDATE notifications SET status='sent',sent_at=now(),last_error=NULL,updated_at=now(),payload=payload||jsonb_build_object('providerReference',$2::text) WHERE id=$1 AND status IN ('sending','unknown')",[row.id,result?.providerReference||null]);
    else if(failure.outcome==='unknown'||!failure.outcome)await pool.query("UPDATE notifications SET status='unknown',last_error=$2,updated_at=now(),payload=CASE WHEN $3::text IS NULL THEN payload ELSE payload||jsonb_build_object('providerReference',$3::text) END WHERE id=$1 AND status IN ('sending','unknown')",[row.id,String(failure.message).slice(0,300),failure.providerReference||null]);
    else if(failure.outcome==='rejected'&&failure.retryable&&attempt<5)await pool.query("UPDATE notifications SET status='queued',scheduled_at=now()+($2::text||' minutes')::interval,last_error=$3,updated_at=now(),payload=CASE WHEN $4::text IS NULL THEN payload ELSE payload||jsonb_build_object('providerReference',$4::text) END WHERE id=$1 AND status IN ('sending','unknown')",[row.id,retryDelayMinutes[Math.min(attempt-1,3)],String(failure.message).slice(0,300),failure.providerReference||null]);
    else await pool.query("UPDATE notifications SET status='failed',last_error=$2,updated_at=now(),payload=CASE WHEN $3::text IS NULL THEN payload ELSE payload||jsonb_build_object('providerReference',$3::text) END WHERE id=$1 AND status IN ('sending','unknown')",[row.id,String(failure.message).slice(0,300),failure.providerReference||null]);
  }
  return {processed:rows.length};
}

export async function cancelPendingAppointmentNotifications(client, businessId, appointmentId, { remindersOnly = false } = {}) {
  await client.query(`UPDATE notifications SET status='cancelled',last_error='Appointment changed before delivery',updated_at=now()
    WHERE business_id=$1 AND appointment_id=$2 AND channel IN ('sms','whatsapp') AND status='queued'
      AND ($3::boolean=false OR notification_type IN ('reminder_24h','reminder_2h'))`, [businessId, appointmentId, remindersOnly]);
}

export function createSmsAdapter(env = process.env, fetchImpl = fetch) {
  if (env.SMS_PROVIDER !== 'africastalking' || !env.AT_USERNAME || !env.AT_API_KEY) return null;
  const endpoint = env.AT_API_URL || (env.NODE_ENV === 'production' ? 'https://api.africastalking.com/version1/messaging' : 'https://api.sandbox.africastalking.com/version1/messaging');
  return {
    async send({ to, message, senderId }) {
      const body = new URLSearchParams({ username: env.AT_USERNAME, to, message });
      if (senderId || env.AT_SENDER_ID) body.set('from', senderId || env.AT_SENDER_ID);
      const response = await fetchImpl(endpoint, { method: 'POST', headers: { apiKey: env.AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) });
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        const recipients = result.SMSMessageData?.Recipients || [];
        if (!recipients.length) throw new Error('SMS provider response did not confirm a recipient');
        const failed = recipients.find(r => !/^success$/i.test(r.status || ''));
        if (failed) { const error = new Error(failed.status || 'SMS delivery was rejected'); error.retryable = /^5|429/.test(String(failed.statusCode || '')); throw error; }
        return { providerReference: recipients[0]?.messageId || null };
      }
      const error = new Error(`SMS provider returned HTTP ${response.status}`);
      error.retryable = response.status === 429 || response.status >= 500;
      throw error;
    },
  };
}

export async function processDueNotifications(pool, adapter, { batchSize = 20, now = new Date() } = {}) {
  if (!adapter) return { processed: 0, skipped: 'sms_provider_not_configured' };
  const client = await pool.connect();
  let rows;
  try {
    await client.query('BEGIN');
    await client.query("UPDATE notifications SET status='failed',last_error='Worker stopped during delivery; outcome needs review',updated_at=now() WHERE status='sending' AND updated_at < now()-interval '10 minutes'");
    const selected = await client.query(`SELECT n.id,n.business_id,n.appointment_id,n.payload,n.attempt_count,COALESCE(bs.sms_sender_id,'') AS sender_id
      FROM notifications n JOIN appointments a ON a.id=n.appointment_id AND a.business_id=n.business_id
      JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id
      JOIN business_settings bs ON bs.business_id=n.business_id
      WHERE n.channel='sms' AND n.status='queued' AND n.scheduled_at <= $1
        AND bs.sms_notifications_enabled AND c.sms_notifications_consent AND c.preferred_notification_channel='sms'
        AND (a.status='confirmed' OR (a.status='cancelled' AND n.notification_type='appointment_update'))
      ORDER BY n.scheduled_at,n.id LIMIT $2 FOR UPDATE OF n SKIP LOCKED`, [now, batchSize]);
    rows = selected.rows;
    for (const row of rows) await client.query("UPDATE notifications SET status='sending',attempt_count=attempt_count+1,updated_at=now() WHERE id=$1 AND business_id=$2", [row.id, row.business_id]);
    // Anything no longer eligible (cancelled booking, disabled SMS or withdrawn consent) is retired.
    await client.query(`UPDATE notifications n SET status='cancelled',last_error='Appointment or SMS consent is no longer eligible',updated_at=now()
      FROM appointments a JOIN customers c ON c.id=a.customer_id AND c.business_id=a.business_id
      LEFT JOIN business_settings bs ON bs.business_id=a.business_id
      WHERE n.appointment_id=a.id AND n.business_id=a.business_id AND n.status='queued' AND n.scheduled_at <= $1
        AND ((a.status<>'confirmed' AND NOT (a.status='cancelled' AND n.notification_type='appointment_update')) OR NOT COALESCE(bs.sms_notifications_enabled,false) OR NOT c.sms_notifications_consent OR c.preferred_notification_channel<>'sms')`, [now]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  for (const row of rows) {
    let result, failure;
    try { result = await adapter.send({ to: row.payload.recipient, message: row.payload.message, senderId: row.sender_id }); }
    catch (error) { failure = error; }
    const attempt = Number(row.attempt_count) + 1;
    if (!failure) {
      await pool.query("UPDATE notifications SET status='sent',sent_at=now(),last_error=NULL,updated_at=now(),payload=payload || jsonb_build_object('providerReference',$3::text) WHERE id=$1 AND business_id=$2 AND status='sending'", [row.id,row.business_id,result?.providerReference || null]);
    } else if (failure.retryable && attempt < 5) {
      const delay = retryDelayMinutes[Math.min(attempt - 1, retryDelayMinutes.length - 1)];
      await pool.query("UPDATE notifications SET status='queued',scheduled_at=now()+($3::text||' minutes')::interval,last_error=$4,updated_at=now() WHERE id=$1 AND business_id=$2 AND status='sending'", [row.id,row.business_id,delay,String(failure.message).slice(0,300)]);
    } else {
      await pool.query("UPDATE notifications SET status='failed',last_error=$3,updated_at=now() WHERE id=$1 AND business_id=$2 AND status='sending'", [row.id,row.business_id,String(failure.message).slice(0,300)]);
    }
  }
  return { processed: rows.length };
}

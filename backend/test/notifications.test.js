import test from 'node:test';
import assert from 'node:assert/strict';
import { createSmsAdapter, createWhatsAppAdapter, isWhatsAppConfigured, queueAppointmentNotifications, queueWhatsAppNotifications } from '../src/notifications.js';

test('WhatsApp stays unconfigured unless credentials and server templates exist', () => {
  assert.equal(createWhatsAppAdapter({WHATSAPP_ACCESS_TOKEN:'secret'}),null);
  assert.equal(isWhatsAppConfigured({WHATSAPP_ACCESS_TOKEN:'secret',WHATSAPP_PHONE_NUMBER_ID:'id'}),false);
  const complete={WHATSAPP_ACCESS_TOKEN:'token',WHATSAPP_PHONE_NUMBER_ID:'id',WHATSAPP_APP_SECRET:'app-secret',WHATSAPP_WEBHOOK_VERIFY_TOKEN:'verify',WHATSAPP_TEMPLATE_CONFIRMATION:'confirm',WHATSAPP_TEMPLATE_REMINDER:'reminder',WHATSAPP_TEMPLATE_THANK_YOU:'thanks',WHATSAPP_TEMPLATE_CANCELLATION:'cancel',WHATSAPP_TEMPLATE_UPDATE:'update'};
  assert.equal(isWhatsAppConfigured(complete),true);
  assert.equal(isWhatsAppConfigured({...complete,WHATSAPP_APP_SECRET:''}),false);
  assert.equal(isWhatsAppConfigured({...complete,WHATSAPP_WEBHOOK_VERIFY_TOKEN:''}),false);
});

test('Meta WhatsApp adapter sends approved templates and records provider references', async () => {
  let request;
  const env={WHATSAPP_ACCESS_TOKEN:'server-secret',WHATSAPP_PHONE_NUMBER_ID:'123',WHATSAPP_API_VERSION:'v22.0'};
  const adapter=createWhatsAppAdapter(env,async(url,options)=>{request={url,options};return new Response(JSON.stringify({messages:[{id:'wamid.1'}]}),{status:200});});
  const result=await adapter.send({to:'+254700000000',templateName:'booking_confirmed',languageCode:'en',parameters:[{type:'text',text:'Amara'}]});
  assert.equal(result.providerReference,'wamid.1');
  assert.equal(request.url,'https://graph.facebook.com/v22.0/123/messages');
  assert.equal(request.options.headers.Authorization,'Bearer server-secret');
  assert.equal(JSON.parse(request.options.body).to,'254700000000');
  assert.equal(JSON.parse(request.options.body).template.name,'booking_confirmed');
});

test('WhatsApp definite rejections are distinguished from uncertain delivery', async () => {
  const env={WHATSAPP_ACCESS_TOKEN:'token',WHATSAPP_PHONE_NUMBER_ID:'123'};
  const send=adapter=>adapter.send({to:'+254700000000',templateName:'confirm'});
  const rejected=createWhatsAppAdapter(env,async()=>new Response(JSON.stringify({error:{message:'bad template'},messages:[{id:'wamid.rejected'}]}),{status:400}));
  await assert.rejects(send(rejected),error=>error.outcome==='rejected'&&!error.retryable&&error.providerReference==='wamid.rejected');
  const throttled=createWhatsAppAdapter(env,async()=>new Response('{"error":{"message":"rate limited"}}',{status:429}));
  await assert.rejects(send(throttled),error=>error.outcome==='rejected'&&error.retryable===true);
  const preSendTimeout=new Error('connect timeout',{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}});
  const beforeSend=createWhatsAppAdapter(env,async()=>{throw preSendTimeout;});
  await assert.rejects(send(beforeSend),error=>error.outcome==='rejected'&&error.retryable===true);
  const afterSendTimeout=Object.assign(new Error('request timed out'),{name:'TimeoutError'});
  const afterSend=createWhatsAppAdapter(env,async()=>{throw afterSendTimeout;});
  await assert.rejects(send(afterSend),error=>error.outcome==='unknown'&&!error.retryable);
  const serverError=createWhatsAppAdapter(env,async()=>new Response(JSON.stringify({messages:[{id:'wamid.uncertain'}]}),{status:503}));
  await assert.rejects(send(serverError),error=>error.outcome==='unknown'&&!error.retryable&&error.providerReference==='wamid.uncertain');
});

test('SMS and WhatsApp outbox creation each require their own consent and selected channel', async () => {
  const old={...process.env};
  Object.assign(process.env,{WHATSAPP_TEMPLATE_CONFIRMATION:'confirm',WHATSAPP_TEMPLATE_REMINDER:'reminder',WHATSAPP_TEMPLATE_THANK_YOU:'thanks',WHATSAPP_TEMPLATE_CANCELLATION:'cancel',WHATSAPP_TEMPLATE_UPDATE:'update'});
  const run=async ({smsConsent=false,whatsappConsent=false,preferred='whatsapp'})=>{
    const inserts=[];
    const client={async query(sql,values){if(sql.includes('SELECT a.starts_at')||sql.includes('SELECT a.reference,a.starts_at'))return {rows:[{starts_at:new Date(Date.now()+3*86400000),reference:'REF123',service_name:'Cut',name:'Client',phone:'+254700000000',whatsapp_phone:'+254711111111',sms_notifications_consent:smsConsent,whatsapp_notifications_consent:whatsappConsent,preferred_notification_channel:preferred,business_name:'Salon',timezone:'Africa/Nairobi',sms_enabled:true,reminder_24h:true,reminder_2h:true,whatsapp_notifications_enabled:true,whatsapp_reminder_24h_enabled:true,whatsapp_reminder_2h_enabled:true}]};inserts.push({sql,values});return {rows:[]};}};
    await queueAppointmentNotifications(client,{businessId:'biz',appointmentId:'appointment',type:'confirmation'});
    await queueWhatsAppNotifications(client,{businessId:'biz',appointmentId:'appointment',type:'confirmation'});
    return inserts;
  };
  try{
    const whatsappOnly=await run({whatsappConsent:true,preferred:'whatsapp'});
    assert.equal(whatsappOnly.filter(x=>x.sql.includes("VALUES($1,$2,'whatsapp'")).length,3);
    assert.equal(whatsappOnly.filter(x=>x.sql.includes("VALUES($1,$2,'sms'")).length,3); // All SMS rows are cancelled because SMS consent is absent.
    assert.ok(whatsappOnly.filter(x=>x.sql.includes("VALUES($1,$2,'sms'")).every(x=>x.values[2]==='cancelled'));
    const smsOnly=await run({smsConsent:true,preferred:'sms'});
    assert.equal(smsOnly.filter(x=>x.sql.includes("VALUES($1,$2,'whatsapp'")).length,0);
    assert.ok(smsOnly.filter(x=>x.sql.includes("VALUES($1,$2,'sms'")).every(x=>x.values[2]==='queued'));
    const none=await run({preferred:'whatsapp'});
    assert.equal(none.filter(x=>x.sql.includes("VALUES($1,$2,'whatsapp'")).length,0);
    const consentWithoutPreference=await run({smsConsent:true,whatsappConsent:true,preferred:'sms'});
    assert.equal(consentWithoutPreference.filter(x=>x.sql.includes("VALUES($1,$2,'whatsapp'")).length,0);
    const thankYouRows=[];
    const thankYouClient={async query(sql,values){if(sql.includes('SELECT a.reference,a.starts_at'))return {rows:[{starts_at:new Date(),reference:'REF123',service_name:'Cut',name:'Client',phone:'+254700000000',whatsapp_phone:'+254711111111',whatsapp_notifications_consent:true,preferred_notification_channel:'whatsapp',business_name:'Salon',timezone:'Africa/Nairobi',whatsapp_notifications_enabled:true,whatsapp_reminder_24h_enabled:true,whatsapp_reminder_2h_enabled:false}]};thankYouRows.push(values);return {rows:[]};}};
    await queueWhatsAppNotifications(thankYouClient,{businessId:'biz',appointmentId:'completed-appointment',type:'thank_you'});
    await queueWhatsAppNotifications(thankYouClient,{businessId:'biz',appointmentId:'completed-appointment',type:'thank_you'});
    assert.equal(thankYouRows.length,2);
    assert.ok(thankYouRows.every(row=>row[4]==='thank_you'&&row[5]==='whatsapp:completed-appointment:thank_you'));
  }finally{for(const key of Object.keys(process.env))if(!(key in old))delete process.env[key];Object.assign(process.env,old);}
});

test('SMS adapter stays disabled without provider credentials', () => {
  assert.equal(createSmsAdapter({ SMS_PROVIDER: 'africastalking', AT_USERNAME: 'test' }), null);
});

test('Africa\'s Talking adapter uses server credentials and an optional sender ID', async () => {
  let request;
  const adapter = createSmsAdapter({ SMS_PROVIDER: 'africastalking', AT_USERNAME: 'sandbox', AT_API_KEY: 'private-key', AT_API_URL: 'https://sms.example.test/send' }, async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ status: 'Success', messageId: 'provider-id' }] } }), { status: 200 });
  });
  const result = await adapter.send({ to: '+254700000000', message: 'Appointment confirmed', senderId: 'GlowDesk' });
  assert.equal(result.providerReference, 'provider-id');
  assert.equal(request.url, 'https://sms.example.test/send');
  assert.equal(request.options.headers.apiKey, 'private-key');
  assert.equal(new URLSearchParams(request.options.body).get('from'), 'GlowDesk');
  assert.equal(new URLSearchParams(request.options.body).get('to'), '+254700000000');
});

test('temporary provider responses can be retried while permanent responses cannot', async () => {
  for (const [status, expected] of [[503, true], [429, true], [400, false]]) {
    const adapter = createSmsAdapter({ SMS_PROVIDER: 'africastalking', AT_USERNAME: 'sandbox', AT_API_KEY: 'private-key' }, async () => new Response('{}', { status }));
    await assert.rejects(adapter.send({ to: '+254700000000', message: 'test' }), error => error.retryable === expected);
  }
  const unconfirmed = createSmsAdapter({ SMS_PROVIDER: 'africastalking', AT_USERNAME: 'sandbox', AT_API_KEY: 'private-key' }, async () => new Response('{}', { status: 200 }));
  await assert.rejects(unconfirmed.send({ to: '+254700000000', message: 'test' }), /did not confirm a recipient/);
});

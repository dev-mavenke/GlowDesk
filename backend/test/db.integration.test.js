import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { processDueNotifications, processDueWhatsAppNotifications, queueWhatsAppNotifications } from '../src/notifications.js';
import { poolConfig } from '../src/db/config.js';
const {
  Pool
} = pg;
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('Neon/PostgreSQL API integration: registration, tenant isolation, CRUD, booking and migration repeatability', async t => {
  if (!process.env.TEST_DATABASE_URL) return t.skip('Set TEST_DATABASE_URL to a disposable, isolated PostgreSQL database.');
  assert.equal(process.env.TEST_DATABASE_ISOLATED, 'true', 'Set TEST_DATABASE_ISOLATED=true only for a disposable test branch/database.');
  const targetUrl = new URL(process.env.TEST_DATABASE_URL);
  const target = `${targetUrl.hostname}/${decodeURIComponent(targetUrl.pathname.slice(1))}`;
  assert.equal(process.env.TEST_DATABASE_CONFIRM, target, `Set TEST_DATABASE_CONFIRM exactly to ${target} after verifying this is a disposable test database.`);
  if (process.env.DATABASE_URL) {
    const configured = new URL(process.env.DATABASE_URL);
    const sameDatabase = `${targetUrl.host}${targetUrl.pathname}` === `${configured.host}${configured.pathname}`;
    assert.ok(!sameDatabase || process.env.TEST_DATABASE_ISOLATED_SCHEMA === 'true', 'If the development database is shared, explicitly set TEST_DATABASE_ISOLATED_SCHEMA=true; the suite will create and drop a unique schema and never write to the public schema.');
  }
  const admin = new Pool(poolConfig({
    connectionString: process.env.TEST_DATABASE_URL,
    dbSsl: process.env.TEST_DB_SSL || 'false',
    max: 1
  }));
  const schema = `glowdesk_it_${randomUUID().replaceAll('-', '')}`;
  const authSchema = `${schema}_auth`;
  let pool;
  let server;
  let authServer;
  try {
    const managedAuthColumns = await admin.query(`SELECT table_schema,table_name,column_name FROM information_schema.columns WHERE table_schema LIKE '%auth%' OR table_name='user' ORDER BY table_schema,table_name,ordinal_position`);
    const managedAuthFieldNames = new Set(managedAuthColumns.rows.filter(row => row.table_schema === 'neon_auth' && row.table_name === 'user').map(row => row.column_name));
    for (const column of ['id', 'email', 'emailVerified']) assert.ok(managedAuthFieldNames.has(column), `Neon Auth schema must expose neon_auth.user.${column} for server verification checks`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`CREATE SCHEMA "${authSchema}"`);
    await admin.query(`CREATE TABLE "${authSchema}"."user" (id text PRIMARY KEY,email text NOT NULL,"emailVerified" boolean NOT NULL DEFAULT false)`);
    const scopedUrl = new URL(process.env.TEST_DATABASE_URL);
    scopedUrl.searchParams.set('options', `-c search_path=${schema},public`);
    const databaseUrl = scopedUrl.toString();
    const child = spawnSync(process.execPath, ['src/db/migrate.js'], {
      cwd: backendDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: databaseUrl,
        DATABASE_URL_UNPOOLED: databaseUrl,
        DB_SSL: process.env.TEST_DB_SSL || 'false'
      },
      timeout: 30000
    });
    assert.equal(child.status, 0, `Migration failed in isolated schema:\n${child.stdout}\n${child.stderr}`);
    const repeat = spawnSync(process.execPath, ['src/db/migrate.js'], {
      cwd: backendDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: databaseUrl,
        DATABASE_URL_UNPOOLED: databaseUrl,
        DB_SSL: process.env.TEST_DB_SSL || 'false'
      },
      timeout: 30000
    });
    assert.equal(repeat.status, 0, `Repeat migration failed:\n${repeat.stdout}\n${repeat.stderr}`);
    process.env.DATABASE_URL = databaseUrl;
    process.env.DATABASE_URL_UNPOOLED = databaseUrl;
    process.env.DB_SSL = process.env.TEST_DB_SSL || 'false';
    process.env.JWT_SECRET = 'glowdesk-isolated-integration-test-secret-32-plus';
    process.env.NODE_ENV = 'test';
    process.env.NEON_AUTH_BASE_URL = '';
    process.env.NEON_AUTH_JWKS_URL = '';
    process.env.NEON_AUTH_DB_SCHEMA = authSchema;
    process.env.AUTH_FORCE_IPV4 = 'false';
    process.env.WHATSAPP_APP_SECRET = 'integration-webhook-secret';
    process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'integration-verify-token';
    process.env.WHATSAPP_TEMPLATE_CONFIRMATION = 'test_confirmation';
    process.env.WHATSAPP_TEMPLATE_REMINDER = 'test_reminder';
    process.env.WHATSAPP_TEMPLATE_THANK_YOU = 'test_thank_you';
    process.env.WHATSAPP_TEMPLATE_CANCELLATION = 'test_cancellation';
    process.env.WHATSAPP_TEMPLATE_UPDATE = 'test_update';
    const {
      app,
      pool: appPool
    } = await import('../src/server.js');
    pool = appPool;
    const whatsappSchema=await pool.query(`SELECT
      (SELECT is_nullable='NO' AND column_default ILIKE '%false%' FROM information_schema.columns WHERE table_schema=$1 AND table_name='customers' AND column_name='whatsapp_notifications_consent') AS consent_default,
      (SELECT is_nullable='NO' AND column_default ILIKE '%sms%' FROM information_schema.columns WHERE table_schema=$1 AND table_name='customers' AND column_name='preferred_notification_channel') AS preferred_channel_default,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conname='customers_preferred_notification_channel_check' AND pg_get_constraintdef(oid) LIKE '%sms%whatsapp%') AS preferred_channel_check,
      EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname='notifications_due_whatsapp_idx' AND indexdef LIKE '%channel%whatsapp%status%queued%') AS whatsapp_due_index,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conname='notifications_status_check' AND pg_get_constraintdef(oid) LIKE '%unknown%') AS unknown_status_check,
      EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname='notifications_unknown_whatsapp_idx') AS unknown_whatsapp_index,
      NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='business_settings' AND column_name='admin_can_manage_notifications') AS admin_notification_delegation_removed,
      EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname='business_members_one_owner_per_user_idx' AND indexdef LIKE '%WHERE (role = ''owner''::text)%') AS one_owner_per_user,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conname='business_members_role_check' AND pg_get_constraintdef(oid) LIKE '%owner%staff%' AND pg_get_constraintdef(oid) NOT LIKE '%admin%') AS two_member_roles,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conname='member_invitations_assignment_check') AS staff_invitation_assignment_required,
      EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='member_staff_assignments') AS staff_account_mapping_table,
      EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='customer_accounts') AS customer_accounts_table,
      EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='customer_account_links') AS customer_account_links_table,
      EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='member_invitations') AS member_invitations_table`,[schema]);
    assert.deepEqual(whatsappSchema.rows[0],{consent_default:true,preferred_channel_default:true,preferred_channel_check:true,whatsapp_due_index:true,unknown_status_check:true,unknown_whatsapp_index:true,admin_notification_delegation_removed:true,one_owner_per_user:true,two_member_roles:true,staff_invitation_assignment_required:true,staff_account_mapping_table:true,customer_accounts_table:true,customer_account_links_table:true,member_invitations_table:true});
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    let publicBookingRequest=0,authRequest=0;
    const call = async (route, {
      method = 'GET',
      token,
      body,
      businessId
    } = {}) => {
      const response = await fetch(`${origin}/api${route}`, {
        method,
        headers: {
          ...(token ? {
            authorization: `Bearer ${token}`
          } : {}),
          ...(businessId ? {'x-glowdesk-business-id':businessId}:{}),
          ...(route.startsWith('/auth/')&&!route.startsWith('/auth/verification-resend-limit')?{'x-forwarded-for':`198.51.100.${++authRequest}`}:{ }),
          ...(body ? {
            'content-type': 'application/json'
          } : {}),
          ...(method==='POST'&&route.includes('/appointments')&&route.startsWith('/public/')?{'x-forwarded-for':`192.0.2.${++publicBookingRequest}`}:{})
        },
        ...(body ? {
          body: JSON.stringify(body)
        } : {})
      });
      let data=null;
      if(response.status!==204){const text=await response.text();try{data=JSON.parse(text);}catch{data={error:text};}}
      return {status:response.status,data};
    };
    const authKeys = await generateKeyPair('EdDSA');
    const publicJwk = await exportJWK(authKeys.publicKey);
    publicJwk.kid = 'glowdesk-isolated-test-key'; publicJwk.alg = 'EdDSA'; publicJwk.use = 'sig';
    authServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    });
    authServer.listen(0, '127.0.0.1'); await once(authServer, 'listening');
    const authOrigin = `http://127.0.0.1:${authServer.address().port}`;
    process.env.NEON_AUTH_BASE_URL = `${authOrigin}/auth`;
    process.env.NEON_AUTH_JWKS_URL = `${authOrigin}/.well-known/jwks.json`;
    const neonUserId = `neon-${randomUUID()}`;
    const neonEmail = `${neonUserId}@example.test`;
    await admin.query(`INSERT INTO "${authSchema}"."user"(id,email,"emailVerified") VALUES($1,$2,false)`, [neonUserId, neonEmail]);
    const unverifiedToken = await new SignJWT({ email: neonEmail }).setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid }).setSubject(neonUserId).setIssuer(authOrigin).setAudience(authOrigin).setExpirationTime('5m').sign(authKeys.privateKey);
    const rejectedWorkspace = await call('/auth/register-neon', { method: 'POST', token: unverifiedToken, body: { name: 'Neon Test', businessName: 'Must Not Exist' } });
    assert.equal(rejectedWorkspace.status, 403);
    assert.equal(rejectedWorkspace.data.code, 'EMAIL_NOT_VERIFIED');
    const rejectedSession = await call('/auth/me', { token: unverifiedToken });
    assert.equal(rejectedSession.status, 403);
    assert.equal(rejectedSession.data.code, 'EMAIL_NOT_VERIFIED');
    assert.equal((await call('/customer/me', { token: unverifiedToken })).status, 403, 'unverified Neon users cannot initialize customer accounts');
    await admin.query(`UPDATE "${authSchema}"."user" SET "emailVerified"=true WHERE id=$1`, [neonUserId]);
    const verifiedToken = await new SignJWT({ email: neonEmail }).setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid }).setSubject(neonUserId).setIssuer(authOrigin).setAudience(authOrigin).setExpirationTime('5m').sign(authKeys.privateKey);
    const verifiedWorkspace = await call('/auth/register-neon', { method: 'POST', token: verifiedToken, body: { name: 'Neon Test', businessName: 'Verified Salon' } });
    assert.equal(verifiedWorkspace.status, 201);
    assert.equal((await call('/auth/me', { token: verifiedToken })).data.user.business_name, 'Verified Salon');
    const repeatedWorkspace = await call('/auth/register-neon', { method: 'POST', token: verifiedToken, body: { name: 'Neon Test', businessName: 'Unrelated Salon Must Not Be Created' } });
    assert.equal(repeatedWorkspace.status, 200);
    assert.equal(repeatedWorkspace.data.user.business_slug, verifiedWorkspace.data.user.business_slug);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM business_members WHERE user_id=(SELECT id FROM users WHERE neon_auth_user_id=$1) AND role=\'owner\'', [neonUserId])).rows[0].count, 1);
    const ownerPublicId=(await pool.query('SELECT id FROM users WHERE neon_auth_user_id=$1',[neonUserId])).rows[0].id;
    const duplicateOwnerBusiness=(await pool.query("INSERT INTO businesses(name,slug) VALUES('Duplicate owner test','duplicate-owner-'||$1) RETURNING id",[randomUUID()])).rows[0].id;
    await assert.rejects(pool.query("INSERT INTO business_members(business_id,user_id,role) VALUES($1,$2,'owner')",[duplicateOwnerBusiness,ownerPublicId]),error=>error.code==='23505','the database must reject a second OWNER membership even outside onboarding');
    await pool.query('DELETE FROM businesses WHERE id=$1',[duplicateOwnerBusiness]);
    const customerNeonUserId = `customer-${randomUUID()}`;
    const customerNeonEmail = `${customerNeonUserId}@example.test`;
    await admin.query(`INSERT INTO "${authSchema}"."user"(id,email,"emailVerified") VALUES($1,$2,true)`, [customerNeonUserId, customerNeonEmail]);
    const customerAccountToken = await new SignJWT({ email: customerNeonEmail }).setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid }).setSubject(customerNeonUserId).setIssuer(authOrigin).setAudience(authOrigin).setExpirationTime('30m').sign(authKeys.privateKey);
    const customerAccountResponse = await call('/customer/me', { token: customerAccountToken });
    assert.equal(customerAccountResponse.status, 200);
    assert.equal(customerAccountResponse.data.account.email, customerNeonEmail);
    assert.equal((await call('/auth/me', { token: customerAccountToken })).status, 403, 'a customer account must not create salon access');
    assert.equal((await call('/customer/me', { token: customerAccountToken })).data.account.id, customerAccountResponse.data.account.id);
    assert.equal((await call('/customer/appointments', { token: customerAccountToken })).data.appointments.length, 0, 'guest history is hidden until the customer proves a booking reference');
    process.env.NEON_AUTH_BASE_URL = '';
    process.env.NEON_AUTH_JWKS_URL = '';
    const callWhatsAppWebhook = async payload => {
      const body=JSON.stringify(payload);
      const signature=`sha256=${createHmac('sha256',process.env.WHATSAPP_APP_SECRET).update(body).digest('hex')}`;
      return fetch(`${origin}/api/webhooks/whatsapp`,{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':signature},body});
    };
    const resendLimitBody = { email: `resend-${schema}@example.test` };
    assert.equal((await call('/auth/verification-resend-limit', { method: 'POST', body: resendLimitBody })).status, 200);
    assert.equal((await call('/auth/verification-resend-limit', { method: 'POST', body: resendLimitBody })).status, 429);
    assert.equal((await call('/services')).status, 401);
    const regA = await call('/auth/register', {
      method: 'POST',
      body: {
        name: 'Amara Owner',
        businessName: 'Amara Salon',
        email: `owner-${schema}@example.test`,
        password: 'integration-password-123'
      }
    });
    assert.equal(regA.status, 201);
    const tokenA = regA.data.token;
    assert.equal(regA.data.user.business_name, 'Amara Salon');
    const userA = await pool.query('SELECT u.id,u.password_hash,b.name,b.slug,bm.role,bs.business_id FROM users u JOIN business_members bm ON bm.user_id=u.id JOIN businesses b ON b.id=bm.business_id JOIN business_settings bs ON bs.business_id=b.id WHERE u.email=$1', [regA.data.user.email]);
    assert.equal(userA.rowCount, 1);
    assert.equal(userA.rows[0].role, 'owner');
    assert.equal(await bcrypt.compare('integration-password-123', userA.rows[0].password_hash), true);
    assert.notEqual(userA.rows[0].password_hash, 'integration-password-123');
    const login = await call('/auth/login', {
      method: 'POST',
      body: {
        email: regA.data.user.email,
        password: 'integration-password-123'
      }
    });
    assert.equal(login.status, 200);
    assert.equal((await call('/auth/login', {
      method: 'POST',
      body: {
        email: regA.data.user.email,
        password: 'wrong-password'
      }
    })).status, 401);
    assert.equal((await call('/auth/me', {
      token: login.data.token
    })).data.user.business_slug, userA.rows[0].slug);
    const smsSettings = await call('/settings/notifications', {
      method: 'PUT',
      token: tokenA,
      body: {
        smsNotificationsEnabled: true,
        reminder24hEnabled: true,
        reminder2hEnabled: true,
        senderId: 'GlowDesk'
      }
    });
    assert.equal(smsSettings.status, 200);
    const defaultBookingSettings=await call('/settings/booking',{token:tokenA});
    assert.equal(defaultBookingSettings.status,200);
    assert.equal(defaultBookingSettings.data.settings.max_advance_days,30);
    assert.equal(defaultBookingSettings.data.settings.min_notice_hours,2);
    const bookingSettings = await call('/settings/booking', { method:'PUT', token:tokenA, body:{maxAdvanceDays:7} });
    assert.equal(bookingSettings.status,200);
    assert.equal(bookingSettings.data.settings.max_advance_days,7);
    const regB = await call('/auth/register', {
      method: 'POST',
      body: {
        name: 'Other Owner',
        businessName: 'Other Salon',
        email: `other-${schema}@example.test`,
        password: 'integration-password-456'
      }
    });
    assert.equal(regB.status, 201);
    const tokenB = regB.data.token;
    const userB = await pool.query('SELECT b.id AS business_id,b.slug FROM users u JOIN business_members bm ON bm.user_id=u.id JOIN businesses b ON b.id=bm.business_id WHERE u.email=$1',[regB.data.user.email]);
    assert.equal((await call('/settings/notifications', {
      token: tokenB
    })).data.settings.sms_notifications_enabled, false);
    assert.equal((await call('/settings/booking',{token:tokenB})).data.settings.max_advance_days,30);
    assert.equal((await call('/settings/booking',{token:tokenB})).data.settings.min_notice_hours,2);
    const serviceA = await call('/services', {
      method: 'POST',
      token: tokenA,
      body: {
        name: 'Silk Press',
        durationMinutes: 60,
        priceKes: 4500
      }
    });
    assert.equal(serviceA.status, 201);
    const serviceB = await call('/services', {
      method: 'POST',
      token: tokenB,
      body: {
        name: 'Other Service',
        durationMinutes: 30,
        priceKes: 2500
      }
    });
    assert.equal(serviceB.status, 201);
    assert.equal((await call('/services', {
      token: tokenA
    })).data.services.some(s => s.id === serviceB.data.service.id), false);
    assert.equal((await call(`/services/${serviceB.data.service.id}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        priceKes: 1
      }
    })).status, 404);
    assert.equal((await call(`/services/${serviceA.data.service.id}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        description: 'Updated service details'
      }
    })).status, 200);
    const staff = await call('/staff', {
      method: 'POST',
      token: tokenA,
      body: {
        name: 'Njeri Stylist',
        role: 'Stylist'
      }
    });
    assert.equal(staff.status, 201);
    const staffId = staff.data.staff.id;
    assert.equal((await call(`/staff/${staffId}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        role: 'Senior stylist'
      }
    })).status, 200);
    assert.equal((await call(`/staff/${staffId}/services/${serviceA.data.service.id}`, {
      method: 'POST',
      token: tokenA
    })).status, 201);
    const schedules = Array.from({
      length: 7
    }, (_, weekday) => ({
      weekday,
      startTime: '00:00',
      endTime: '23:59'
    }));
    assert.equal((await call(`/staff/${staffId}/schedule`, {
      method: 'PUT',
      token: tokenA,
      body: {
        schedules: [schedules[0], schedules[0]]
      }
    })).status, 400);
    assert.equal((await call(`/staff/${staffId}/schedule`, {
      method: 'PUT',
      token: tokenA,
      body: {
        schedules
      }
    })).status, 200);
    assert.equal((await call('/staff', {
      token: tokenA
    })).data.staff[0].services.length, 1);
    const unassignedStaff = await call('/staff', { method: 'POST', token: tokenA, body: { name: 'Zulu Assistant', role: 'Stylist' } });
    assert.equal(unassignedStaff.status, 201);
    const invitation = await call('/members/invitations', { method: 'POST', token: tokenA, body: { email: `invited-${schema}@example.test`, role: 'staff', staffId: unassignedStaff.data.staff.id } });
    assert.equal(invitation.status, 201);
    const invitationToken = new URL(invitation.data.inviteUrl).searchParams.get('token');
    assert.ok(invitationToken);
    process.env.NEON_AUTH_BASE_URL = `${authOrigin}/auth`;
    process.env.NEON_AUTH_JWKS_URL = `${authOrigin}/.well-known/jwks.json`;
    assert.equal((await call('/auth/accept-invitation', { method: 'POST', token: customerAccountToken, body: { token: invitationToken } })).status, 400, 'an invite cannot be accepted from a different verified email');
    const invitedNeonId = `invited-${randomUUID()}`;
    const invitedEmail = `invited-${schema}@example.test`;
    await admin.query(`INSERT INTO "${authSchema}"."user"(id,email,"emailVerified") VALUES($1,$2,true)`, [invitedNeonId, invitedEmail]);
    const invitedIdentityToken = await new SignJWT({ email: invitedEmail, name: 'Invited Stylist' }).setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid }).setSubject(invitedNeonId).setIssuer(authOrigin).setAudience(authOrigin).setExpirationTime('5m').sign(authKeys.privateKey);
    process.env.NEON_AUTH_BASE_URL = `${authOrigin}/auth`;
    process.env.NEON_AUTH_JWKS_URL = `${authOrigin}/.well-known/jwks.json`;
    const acceptedInvitation = await call('/auth/accept-invitation', { method: 'POST', token: invitedIdentityToken, body: { token: invitationToken } });
    assert.equal(acceptedInvitation.status, 201);
    assert.equal(acceptedInvitation.data.role, 'staff');
    assert.equal((await call('/auth/accept-invitation', { method: 'POST', token: invitedIdentityToken, body: { token: invitationToken } })).status, 400, 'invitation links are one use');
    assert.equal((await call('/dashboard/stats', { token: invitedIdentityToken })).status, 403);
    assert.equal((await call('/auth/me', { token: invitedIdentityToken })).data.user.role, 'staff');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM business_members WHERE user_id=(SELECT id FROM users WHERE neon_auth_user_id=$1)', [invitedNeonId])).rows[0].count, 1, 'invited staff receives only the explicitly invited salon membership');
    const invitedStaffSetup = await Promise.all([
      call('/auth/register-neon', { method: 'POST', token: invitedIdentityToken, body: { name: 'Invited Stylist', businessName: 'Stylist-Owned Salon' } }),
      call('/auth/register-neon', { method: 'POST', token: invitedIdentityToken, body: { name: 'Invited Stylist', businessName: 'Duplicate Salon Must Not Exist' } })
    ]);
    assert.deepEqual(invitedStaffSetup.map(result => result.status).sort(), [200, 201], 'concurrent setup retries create one owner workspace');
    const ownSalon = invitedStaffSetup.find(result => result.status === 201).data.user;
    const ownSalonRetry = invitedStaffSetup.find(result => result.status === 200).data.user;
    assert.equal(ownSalonRetry.businessId, ownSalon.businessId);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM business_members WHERE user_id=(SELECT id FROM users WHERE neon_auth_user_id=$1) AND role='owner'", [invitedNeonId])).rows[0].count, 1);
    assert.equal((await pool.query("SELECT role FROM business_members WHERE user_id=(SELECT id FROM users WHERE neon_auth_user_id=$1) AND business_id=$2", [invitedNeonId, userA.rows[0].business_id])).rows[0].role, 'staff', 'owning a salon preserves the existing invited staff membership');
    assert.equal((await call('/auth/workspaces', { token: invitedIdentityToken })).data.workspaces.length, 2);
    process.env.NEON_AUTH_BASE_URL = '';
    process.env.NEON_AUTH_JWKS_URL = '';
    // Creating an operational staff profile never creates or assigns a login.
    const profileLoginCount=await pool.query('SELECT count(*)::int AS count FROM business_members WHERE business_id=$1',[userA.rows[0].business_id]);
    assert.equal(profileLoginCount.rows[0].count,2, 'staff profiles are independent; only the accepted invitation added a login membership');
    const staffUserId=randomUUID();
    await pool.query('INSERT INTO users(id,email,password_hash,name) VALUES($1,$2,$3,$4)',[staffUserId,`staff-${schema}@example.test`,await bcrypt.hash('staff-password',4),'Assigned Stylist']);
    assert.equal((await call('/members',{method:'POST',token:tokenA,body:{email:`staff-${schema}@example.test`,role:'admin'}})).status,400,'the former ADMIN role cannot be assigned through member management');
    assert.equal((await call('/members/invitations',{method:'POST',token:tokenA,body:{email:`admin-${schema}@example.test`,role:'admin'}})).status,400,'the former ADMIN role cannot be invited');
    assert.equal((await call('/members',{method:'POST',token:tokenA,body:{email:`staff-${schema}@example.test`,role:'staff',staffId}})).status,201);
    const staffToken=jwt.sign({sub:staffUserId},process.env.JWT_SECRET,{expiresIn:'1h'});
    const ownSchedule=await call('/staff/me/schedule',{token:staffToken});
    assert.equal(ownSchedule.status,200);
    assert.equal(ownSchedule.data.schedule.length,7,'staff can read only the working hours for their assigned profile');
    assert.equal((await call('/staff',{token:staffToken})).status,403,'staff cannot list other salon staff or schedules');
    assert.equal((await call('/settings/access',{token:tokenA})).status,404,'the separate ADMIN permission settings route has been removed');
    assert.equal((await call('/services',{method:'POST',token:staffToken,body:{name:'Forbidden Service',durationMinutes:30,priceKes:1}})).status,403);
    assert.equal((await call('/staff',{token:staffToken})).status,403);
    assert.equal((await call('/customers',{token:staffToken})).status,403);
    assert.equal((await call('/customers',{method:'POST',token:staffToken,body:{name:'Blocked Customer',phone:'+254700333333'}})).status,403);
    assert.equal((await call('/dashboard/stats',{token:staffToken})).status,403);
    assert.equal((await call('/settings/booking',{token:staffToken})).status,403);
    assert.equal((await call('/settings/notifications',{token:staffToken})).status,403);
    assert.equal((await call('/members',{token:staffToken})).status,403);
    assert.equal((await call('/auth/me',{token:staffToken,businessId:randomUUID()})).status,403);
    assert.equal((await call(`/members/${userA.rows[0].id}`,{method:'DELETE',token:tokenA})).status,409);
    assert.equal((await pool.query("SELECT role FROM business_members WHERE business_id=$1 AND user_id=$2",[userA.rows[0].business_id,userA.rows[0].id])).rows[0].role,'owner');
    assert.equal((await call('/settings/notifications',{token:tokenA})).status,200);
    assert.equal((await call('/settings/whatsapp',{token:tokenA})).status,200);
    assert.equal((await call('/settings/notifications',{token:staffToken})).status,403);
    assert.equal((await call('/settings/whatsapp',{token:staffToken})).status,403);
    assert.equal((await call('/settings/booking',{method:'PUT',token:staffToken,body:{maxAdvanceDays:14}})).status,403);
    const customer = await call('/customers', {
      method: 'POST',
      token: tokenA,
      body: {
        name: 'Client One',
        phone: '+254 700-000-001',
        email: 'client@example.test',
        notes: 'Prefers morning appointments'
      }
    });
    assert.equal(customer.status, 201);
    assert.equal(customer.data.customer.phone, '+254700000001');
    assert.equal((await call(`/customers/${customer.data.customer.id}`, {
      token: tokenB
    })).status, 404);
    const duplicateCustomer = await call('/customers', {
      method: 'POST',
      token: tokenA,
      body: {
        name: ' client   one ',
        phone: '0700 000 001',
        email: 'changed@example.test',
        notes: 'Do not overwrite existing notes'
      }
    });
    assert.equal(duplicateCustomer.status, 200);
    assert.equal(duplicateCustomer.data.customer.id, customer.data.customer.id);
    assert.equal(duplicateCustomer.data.customer.email, 'client@example.test');
    assert.equal(duplicateCustomer.data.customer.notes, 'Prefers morning appointments');
    assert.equal((await call('/customers?q=0700%20000%20001', {
      token: tokenA
    })).data.customers[0].id, customer.data.customer.id);
    assert.equal((await call('/customers', {
      method: 'POST',
      token: tokenA,
      body: {
        name: 'Different Person',
        phone: '254700000001'
      }
    })).status, 409);
    const customerB = await call('/customers', {
      method: 'POST',
      token: tokenB,
      body: {
        name: 'Client One',
        phone: '0700 000 001'
      }
    });
    assert.equal(customerB.status, 201);
    assert.notEqual(customerB.data.customer.id, customer.data.customer.id);
    const staffB=await call('/staff',{method:'POST',token:tokenB,body:{name:'Other Salon Stylist'}});
    assert.equal(staffB.status,201);
    const foreignCustomer=(await pool.query('INSERT INTO customers(business_id,name,phone) VALUES($1,$2,$3) RETURNING id',[userB.rows[0].business_id,'Foreign Booking Customer',`+254711${schema.slice(-6)}`])).rows[0];
    const foreignAppointment=(await pool.query(`INSERT INTO appointments(business_id,customer_id,staff_id,service_id,starts_at,ends_at,status)
      VALUES($1,$2,$3,$4,now()+interval '14 days',now()+interval '14 days 30 minutes','pending') RETURNING id`,[userB.rows[0].business_id,foreignCustomer.id,staffB.data.staff.id,serviceB.data.service.id])).rows[0];
    assert.equal((await call(`/appointments/${foreignAppointment.id}`,{token:staffToken})).status,404);
    assert.equal((await call(`/appointments/${foreignAppointment.id}`,{token:staffToken,businessId:userA.rows[0].business_id})).status,404);
    assert.equal((await call(`/customers/${customerB.data.customer.id}`, {
      token: tokenA
    })).status, 404);
    assert.equal((await call(`/customers/${customerB.data.customer.id}`,{token:staffToken})).status,403);
    assert.equal((await call('/members',{method:'POST',token:tokenB,body:{email:`staff-${schema}@example.test`,role:'staff',staffId:staffB.data.staff.id}})).status,201);
    assert.equal((await call('/members',{method:'POST',token:tokenB,body:{email:`staff-${schema}@example.test`,role:'staff',staffId}})).status,404);
    const staffWorkspaces=await call('/auth/workspaces',{token:staffToken});
    assert.equal(staffWorkspaces.data.workspaces.length,2, 'staff may join multiple salons while remaining restricted in each');
    const switchedStaff=await call('/auth/me',{token:staffToken,businessId:userB.rows[0].business_id});
    assert.equal(switchedStaff.status,200);
    assert.equal(switchedStaff.data.user.businessId,userB.rows[0].business_id);
    assert.equal((await call(`/customers/${customer.data.customer.id}`,{token:staffToken,businessId:userB.rows[0].business_id})).status,403);
    assert.equal((await call(`/customers/${customer.data.customer.id}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        notes: 'Prefers morning appointments'
      }
    })).status, 200);
    assert.equal((await call(`/customers/${customer.data.customer.id}`, {
      token: tokenA
    })).data.customer.name, 'Client One');
    const publicInfo = await call(`/public/${userA.rows[0].slug}`);
    assert.equal(publicInfo.status, 200);
    assert.equal(publicInfo.data.business.timezone, 'Africa/Nairobi');
    assert.ok(publicInfo.data.services.some(item => item.id === serviceA.data.service.id));
    assert.ok(publicInfo.data.staff.some(item => item.id === staffId));
    const foreignPublicInfo = await call(`/public/${userB.rows[0].slug}`);
    assert.equal(foreignPublicInfo.status, 200);
    assert.ok(foreignPublicInfo.data.services.some(item => item.id === serviceB.data.service.id));
    assert.equal(foreignPublicInfo.data.services.some(item => item.id === serviceA.data.service.id), false);
    assert.equal((await call('/public/not-a-real-salon-slug')).status, 404);
    assert.equal('customers' in publicInfo.data, false);
    assert.equal('business_members' in publicInfo.data, false);
    assert.equal('id' in publicInfo.data.business, false);
    assert.equal('email' in publicInfo.data.business, false);
    const future = new Date(Date.now() + 2 * 86400000);
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(future);
    assert.equal((await call(`/public/${userA.rows[0].slug}/availability?date=2026-02-31&serviceId=${serviceA.data.service.id}&staffId=${staffId}`)).status, 400);
    const available = await call(`/public/${userA.rows[0].slug}/availability?date=${date}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.equal(available.status, 200);
    assert.ok(available.data.slots.length > 0);
    await pool.query("UPDATE business_settings SET booking_rules=jsonb_set(COALESCE(booking_rules,'{}'::jsonb),'{minNoticeHours}','5'::jsonb,true) WHERE business_id=$1", [userA.rows[0].business_id]);
    const todayInNairobi = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const noticeSlots = await call(`/public/${userA.rows[0].slug}/availability?date=${todayInNairobi}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.equal(noticeSlots.status, 200);
    assert.ok(noticeSlots.data.slots.every(item => new Date(item.starts_at).getTime() > Date.now() + 5 * 3600000), 'availability honors the salon’s configured minimum notice');
    await pool.query("UPDATE business_settings SET booking_rules=jsonb_set(COALESCE(booking_rules,'{}'::jsonb),'{minNoticeHours}','2'::jsonb,true) WHERE business_id=$1", [userA.rows[0].business_id]);
    const offGrid = await call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: {
        serviceId: serviceA.data.service.id,
        staffId,
        startsAt: new Date(`${date}T10:07:00+03:00`).toISOString(),
        customer: {
          name: 'Off Grid',
          phone: '+254700000009'
        }
      }
    });
    assert.equal(offGrid.status, 409);
    const slot = available.data.slots.find(s => new Date(s.starts_at).getTime() > Date.now() + 12 * 3600000);
    assert.ok(slot);
    const bookingBody = {
      serviceId: serviceA.data.service.id,
      staffId,
      startsAt: new Date(slot.starts_at).toISOString(),
      smsNotificationsConsent: true,
      customer: {
        name: 'Client One',
        phone: '0700 000 001',
        email: 'new@example.test'
      }
    };
    const parallel = await Promise.all([call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: bookingBody
    }), call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: bookingBody
    })]);
    assert.deepEqual(parallel.map(r => r.status).sort(), [201, 409]);
    const appointment = parallel.find(r => r.status === 201).data.appointment;
    assert.equal('customer' in appointment, false);
    for (const privateField of ['customer_id', 'customerId', 'name', 'phone', 'email']) assert.equal(privateField in appointment, false);
    const appointmentId = (await pool.query('SELECT id FROM appointments WHERE reference=$1', [appointment.reference])).rows[0].id;
    const linkedAppointment = await pool.query('SELECT customer_id FROM appointments WHERE id=$1 AND business_id=$2', [appointmentId, userA.rows[0].business_id]);
    assert.equal(linkedAppointment.rows[0].customer_id, customer.data.customer.id);
    const accountSlot = available.data.slots.find(candidate => new Date(candidate.starts_at).getTime() > new Date(slot.starts_at).getTime() + 60 * 60000);
    assert.ok(accountSlot, 'a separate slot should be available for the verified customer-account fixture');
    const guestAccountBooking = await call(`/public/${userA.rows[0].slug}/appointments`, { method: 'POST', body: { serviceId: serviceA.data.service.id, staffId, startsAt: new Date(accountSlot.starts_at).toISOString(), customer: { name: 'Verified Account Guest', phone: '+254700000021', email: customerNeonEmail } } });
    assert.equal(guestAccountBooking.status, 201);
    process.env.NEON_AUTH_BASE_URL = `${authOrigin}/auth`;
    process.env.NEON_AUTH_JWKS_URL = `${authOrigin}/.well-known/jwks.json`;
    const claimedBooking = await call('/customer/claim-booking', { method: 'POST', token: customerAccountToken, body: { salonSlug: userA.rows[0].slug, reference: guestAccountBooking.data.appointment.reference } });
    assert.equal(claimedBooking.status, 201);
    assert.equal((await call('/customer/claim-booking', { method: 'POST', token: customerAccountToken, body: { salonSlug: userB.rows[0].slug, reference: guestAccountBooking.data.appointment.reference } })).status, 404);
    const customerPortalHistory = await call('/customer/appointments', { token: customerAccountToken });
    assert.equal(customerPortalHistory.status, 200);
    assert.equal(customerPortalHistory.data.appointments.length, 1);
    assert.equal(customerPortalHistory.data.appointments[0].business_slug, userA.rows[0].slug);
    const customerProfile = await call('/customer/me', { method: 'PATCH', token: customerAccountToken, body: { name: 'Verified Guest', phone: '+254700000022', smsNotificationsConsent: true, whatsappNotificationsConsent: false, preferredNotificationChannel: 'sms' } });
    assert.equal(customerProfile.status, 200);
    assert.equal(customerProfile.data.account.sms_notifications_consent, true);
    assert.equal(customerProfile.data.account.whatsapp_notifications_consent, false);
    const linkedPreferences = await pool.query('SELECT sms_notifications_consent,whatsapp_notifications_consent,preferred_notification_channel FROM customers WHERE id=(SELECT customer_id FROM customer_account_links WHERE customer_account_id=$1 AND business_id=$2)', [customerAccountResponse.data.account.id, userA.rows[0].business_id]);
    assert.deepEqual(linkedPreferences.rows[0], { sms_notifications_consent: true, whatsapp_notifications_consent: false, preferred_notification_channel: 'sms' });
    const customerRescheduleSlot = available.data.slots.find(candidate => new Date(candidate.starts_at).getTime() > new Date(accountSlot.starts_at).getTime() + 60 * 60000 && new Date(candidate.starts_at).getTime() > Date.now() + 25 * 3600000);
    assert.ok(customerRescheduleSlot);
    const customerAppointmentId = (await pool.query('SELECT id FROM appointments WHERE reference=$1', [guestAccountBooking.data.appointment.reference])).rows[0].id;
    assert.equal((await call(`/customer/appointments/${foreignAppointment.id}`, { method: 'PATCH', token: customerAccountToken, body: { startsAt: new Date(customerRescheduleSlot.starts_at).toISOString() } })).status, 404);
    assert.equal((await call(`/customer/appointments/${customerAppointmentId}`, { method: 'PATCH', token: customerAccountToken, body: { startsAt: new Date(customerRescheduleSlot.starts_at).toISOString() } })).status, 200);
    assert.equal((await call(`/customer/appointments/${customerAppointmentId}/status`, { method: 'PATCH', token: customerAccountToken, body: { status: 'cancelled' } })).status, 200);
    assert.equal((await call('/customer/appointments', { token: customerAccountToken })).data.appointments[0].status, 'cancelled');
    process.env.NEON_AUTH_BASE_URL = '';
    process.env.NEON_AUTH_JWKS_URL = '';
    const staffAppointments=await call('/appointments?view=all',{token:staffToken});
    assert.equal(staffAppointments.status,200);
    assert.deepEqual(staffAppointments.data.appointments.map(item=>item.id).sort(),[appointmentId,customerAppointmentId].sort());
    for(const privateField of ['price_kes','actual_amount_paid_kes','notification_status','notification_type','notification_channel'])assert.equal(privateField in staffAppointments.data.appointments[0],false);
    const staffAppointment=await call(`/appointments/${appointmentId}`,{token:staffToken});
    assert.equal(staffAppointment.status,200);
    assert.equal(staffAppointment.data.appointment.phone,customer.data.customer.phone);
    assert.equal('email' in staffAppointment.data.appointment,false);
    assert.equal('price_kes' in staffAppointment.data.appointment,false);
    assert.equal((await call(`/appointments/${appointmentId}/notifications`,{token:staffToken})).status,403);
    assert.equal((await call('/appointments',{method:'POST',token:staffToken,body:{}})).status,403);
    assert.equal((await call(`/appointments/${appointmentId}/status`,{method:'PATCH',token:staffToken,body:{status:'confirmed',actualAmountPaidKes:100}})).status,403);
    assert.equal((await call(`/appointments/${appointmentId}`, {
      token: tokenB
    })).status, 404);
    const availableAfterBooking = await call(`/public/${userA.rows[0].slug}/availability?date=${date}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const nextSlot = availableAfterBooking.data.slots.find(s => new Date(s.starts_at) > new Date(appointment.starts_at));
    assert.ok(nextSlot);
    const unsafeNameMatch = await call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: {
        ...bookingBody,
        startsAt: new Date(nextSlot.starts_at).toISOString(),
        customer: {
          name: 'Someone Else',
          phone: '+254700000001'
        }
      }
    });
    assert.equal(unsafeNameMatch.status, 409);
    assert.equal((await call(`/appointments/${appointmentId}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        startsAt: new Date(nextSlot.starts_at).toISOString()
      }
    })).status, 200);
    const secondReturningBooking = await call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: {
        ...bookingBody,
        startsAt: new Date(slot.starts_at).toISOString(),
        customer: {
          name: 'Client One',
          phone: '+254-700-000-001'
        }
      }
    });
    assert.equal(secondReturningBooking.status, 201);
    const customerRows = await pool.query('SELECT id,phone FROM customers WHERE business_id=$1 AND regexp_replace(phone, \'[^0-9]\', \'\', \'g\')=ANY($2::text[])', [userA.rows[0].business_id, ['254700000001', '0700000001', '700000001']]);
    assert.equal(customerRows.rowCount, 1);
    assert.equal(customerRows.rows[0].id, customer.data.customer.id);
    const pastDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date-1)::text AS date")).rows[0].date;
    const pastAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${pastDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.equal(pastAvailability.status,200);
    assert.equal(pastAvailability.data.slots.length,0);
    const pastBooking=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:`${pastDate}T12:00:00+03:00`,customer:{name:'Past Booking',phone:'0711999899'}}});
    assert.equal(pastBooking.status,400);
    const pastReschedule=await call(`/appointments/${appointmentId}`,{method:'PATCH',token:tokenA,body:{startsAt:`${pastDate}T12:00:00+03:00`}});
    assert.equal(pastReschedule.status,400);
    const policyDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+8)::text AS date")).rows[0].date;
    const outsideAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${policyDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.equal(outsideAvailability.status,400);
    assert.equal(outsideAvailability.data.slots.length,0);
    assert.match(outsideAvailability.data.unavailableReason,/7 days/);
    const outsideBooking=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:`${policyDate}T00:30:00+03:00`,customer:{name:'Outside Range',phone:'0711999888'}}});
    assert.equal(outsideBooking.status,400);
    assert.match(outsideBooking.data.error,/7 days/);
    const shortNotice=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:new Date(Date.now()+60*60*1000).toISOString(),customer:{name:'Short Notice',phone:'0711999777'}}});
    assert.equal(shortNotice.status,400);
    assert.match(shortNotice.data.error,/2 hours/);
    const outsideReschedule=await call(`/appointments/${appointmentId}`,{method:'PATCH',token:tokenA,body:{startsAt:new Date(`${policyDate}T12:00:00+03:00`).toISOString()}});
    assert.equal(outsideReschedule.status,400);
    assert.match(outsideReschedule.data.error,/7 days/);
    const shortNoticeReschedule=await call(`/appointments/${appointmentId}`,{method:'PATCH',token:tokenA,body:{startsAt:new Date(Date.now()+60*60*1000).toISOString()}});
    assert.equal(shortNoticeReschedule.status,400);
    assert.match(shortNoticeReschedule.data.error,/2 hours/);

    // Prove older bookings stay visible after tightening the salon's limit.
    await call('/settings/booking',{method:'PUT',token:tokenA,body:{maxAdvanceDays:30}});
    const retainedDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+20)::text AS date")).rows[0].date;
    const retainedAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${retainedDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.equal(retainedAvailability.status,200);
    const retainedSlot=retainedAvailability.data.slots[0];
    assert.ok(retainedSlot);
    const retainedBooking=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:new Date(retainedSlot.starts_at).toISOString(),customer:{name:'Retained Booking',phone:'0711999666'}}});
    assert.equal(retainedBooking.status,201);
    const reduced=await call('/settings/booking',{method:'PUT',token:tokenA,body:{maxAdvanceDays:7}});
    assert.equal(reduced.data.settings.max_advance_days,7);
    const retainedVisible=await call(`/appointments?view=all&from=${retainedDate}&to=${retainedDate}`,{token:tokenA});
    const retainedListed=retainedVisible.data.appointments.find(item=>item.reference===retainedBooking.data.appointment.reference);
    assert.ok(retainedListed);
    assert.equal(new Date(retainedListed.starts_at).toISOString(),new Date(retainedBooking.data.appointment.starts_at).toISOString());

    for(const days of [7,14,30,60,90]){
      const setting=await call('/settings/booking',{method:'PUT',token:tokenA,body:{maxAdvanceDays:days}});
      assert.equal(setting.status,200);
      assert.equal(setting.data.settings.max_advance_days,days);
      assert.equal(setting.data.settings.min_notice_hours,2);
      const boundary=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+$1::int)::text AS date",[days])).rows[0].date;
      const boundaryAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${boundary}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
      assert.equal(boundaryAvailability.status,200,`The ${days}-day boundary date should be available.`);
      assert.ok(boundaryAvailability.data.slots.length>0,`${days}-day window should include its local-date boundary.`);
    }
    await call('/settings/booking',{method:'PUT',token:tokenA,body:{maxAdvanceDays:7}});
    const newCustomerSlotData = await call(`/public/${userA.rows[0].slug}/availability?date=${date}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const newCustomerSlot = newCustomerSlotData.data.slots.find(s => new Date(s.starts_at) > new Date(nextSlot.starts_at));
    assert.ok(newCustomerSlot);
    const firstPublicBooking = await call(`/public/${userA.rows[0].slug}/appointments`, {
      method: 'POST',
      body: {
        serviceId: serviceA.data.service.id,
        staffId,
        startsAt: new Date(newCustomerSlot.starts_at).toISOString(),
        customer: {
          name: 'First Public Customer',
          phone: '0711 234 567'
        }
      }
    });
    assert.equal(firstPublicBooking.status, 201);
    assert.equal('phone' in firstPublicBooking.data.appointment, false);
    const autoCustomer = await pool.query('SELECT c.id,c.phone,a.customer_id FROM customers c JOIN appointments a ON a.customer_id=c.id AND a.business_id=c.business_id WHERE c.business_id=$1 AND c.phone=$2 AND a.reference=$3', [userA.rows[0].business_id, '+254711234567', firstPublicBooking.data.appointment.reference]);
    assert.equal(autoCustomer.rowCount, 1);
    assert.equal(autoCustomer.rows[0].customer_id, autoCustomer.rows[0].id);
    const beforeManualSlot = await call(`/public/${userA.rows[0].slug}/availability?date=${date}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const manualSlot = beforeManualSlot.data.slots.find(s => new Date(s.starts_at) > new Date(newCustomerSlot.starts_at));
    assert.ok(manualSlot);
    const manualAppointment = await call('/appointments', {
      method: 'POST',
      token: tokenA,
      body: {
        customerId: customer.data.customer.id,
        serviceId: serviceA.data.service.id,
        staffId,
        startsAt: new Date(manualSlot.starts_at).toISOString()
      }
    });
    assert.equal(manualAppointment.status, 201);
    assert.equal(manualAppointment.data.appointment.status, 'confirmed');
    assert.equal((await call('/appointments', {
      method: 'POST',
      token: tokenB,
      body: {
        customerId: customer.data.customer.id,
        serviceId: serviceA.data.service.id,
        staffId,
        startsAt: new Date(manualSlot.starts_at).toISOString()
      }
    })).status, 404);
    const linkedManual = await pool.query('SELECT customer_id FROM appointments WHERE id=$1 AND business_id=$2', [manualAppointment.data.appointment.id, userA.rows[0].business_id]);
    assert.equal(linkedManual.rows[0].customer_id, customer.data.customer.id);
    const pageOne = await call(`/appointments?view=upcoming&status=pending&staffId=${staffId}&from=${date}&to=${date}&limit=1`, {
      token: tokenA
    });
    assert.equal(pageOne.status, 200);
    assert.equal(pageOne.data.appointments.length, 1);
    assert.equal(pageOne.data.appointments[0].status, 'pending');
    assert.equal(pageOne.data.appointments[0].staff, 'Njeri Stylist');
    assert.equal(pageOne.data.hasMore, true);
    const pageTwo = await call(`/appointments?view=upcoming&status=pending&staffId=${staffId}&from=${date}&to=${date}&limit=1&cursor=${encodeURIComponent(pageOne.data.nextCursor)}`, {
      token: tokenA
    });
    assert.equal(pageTwo.status, 200);
    assert.equal(pageTwo.data.appointments.length, 1);
    assert.notEqual(pageTwo.data.appointments[0].id, pageOne.data.appointments[0].id);
    const appointmentList = await call(`/appointments?from=${date}&to=${date}`, {
      token: tokenA
    });
    assert.equal(appointmentList.status, 200);
    assert.ok(appointmentList.data.appointments.some(a => a.id === appointmentId));
    const customerHistory = await call(`/customers/${customer.data.customer.id}`, {
      token: tokenA
    });
    assert.ok(customerHistory.data.appointments.some(a => a.id === appointmentId));
    assert.equal(customerHistory.data.appointments.length, 3);
    assert.ok(customerHistory.data.appointments.every(a => a.service === 'Silk Press' && a.starts_at));
    assert.deepEqual(new Set(customerHistory.data.appointments.map(a => a.status)), new Set(['pending', 'confirmed']));
    assert.equal((await call(`/customers/${customerB.data.customer.id}`, {
      token: tokenB
    })).data.appointments.length, 0);
    assert.equal((await call(`/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'confirmed'
      }
    })).status, 200);
    const confirmationNotifications = await call(`/appointments/${appointmentId}/notifications`, {
      token: tokenA
    });
    assert.equal(confirmationNotifications.status, 200);
    assert.equal(confirmationNotifications.data.notifications.length, 3);
    assert.ok(confirmationNotifications.data.notifications.every(n => n.status === 'queued'));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='whatsapp'",[appointmentId])).rows[0].count,0);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='sms' AND status='queued'",[appointmentId])).rows[0].count,3);
    assert.equal((await call(`/appointments/${appointmentId}/notifications`, {
      token: tokenB
    })).status, 404);
    assert.equal((await call(`/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'confirmed'
      }
    })).status, 409);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1', [appointmentId])).rows[0].count, 3);
    const notifyRow = (await pool.query("SELECT id FROM notifications WHERE appointment_id=$1 AND notification_type='booking_confirmation'", [appointmentId])).rows[0];
    await processDueNotifications(pool, {
      async send() {
        const error = new Error('Temporary SMS outage');
        error.retryable = true;
        error.outcome = 'rejected';
        throw error;
      }
    }, {
      now: new Date(Date.now() + 1000)
    });
    const retried = await pool.query("SELECT status,attempt_count FROM notifications WHERE id=$1", [notifyRow.id]);
    assert.equal(retried.rows[0].status, 'queued');
    assert.equal(retried.rows[0].attempt_count, 1);
    await pool.query("UPDATE notifications SET scheduled_at=now() WHERE id=$1", [notifyRow.id]);
    let sentCount = 0;
    await processDueNotifications(pool, {
      async send() {
        sentCount++;
        return {
          providerReference: 'test-provider-reference'
        };
      }
    });
    await processDueNotifications(pool, {
      async send() {
        sentCount++;
        return {
          providerReference: 'duplicate'
        };
      }
    });
    assert.equal(sentCount, 1);
    assert.equal((await pool.query("SELECT status FROM notifications WHERE id=$1", [notifyRow.id])).rows[0].status, 'sent');
    const whatsappDefaults=await call('/settings/whatsapp',{token:tokenA});
    assert.equal(whatsappDefaults.status,200);
    assert.equal(whatsappDefaults.data.settings.whatsapp_notifications_enabled,false);
    const enableWhatsApp=await call('/settings/whatsapp',{method:'PUT',token:tokenA,body:{enabled:true,reminder24hEnabled:true,reminder2hEnabled:true}});
    assert.equal(enableWhatsApp.status,200);
    const whatsappDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+4)::text AS date")).rows[0].date;
    const whatsappAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${whatsappDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const whatsappSlot=whatsappAvailability.data.slots[0];
    assert.ok(whatsappSlot);
    const whatsappBooking=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:new Date(whatsappSlot.starts_at).toISOString(),customer:{name:'WhatsApp Client',phone:'+254700000011',whatsappPhone:'+254711111112'},smsNotificationsConsent:false,whatsappNotificationsConsent:true,preferredNotificationChannel:'whatsapp'}});
    assert.equal(whatsappBooking.status,201);
    const whatsappAppointment=(await pool.query('SELECT id,customer_id FROM appointments WHERE reference=$1 AND business_id=$2',[whatsappBooking.data.appointment.reference,userA.rows[0].business_id])).rows[0];
    const optedIn=await pool.query('SELECT whatsapp_phone,whatsapp_notifications_consent,sms_notifications_consent,preferred_notification_channel FROM customers WHERE id=$1',[whatsappAppointment.customer_id]);
    assert.deepEqual(optedIn.rows[0],{whatsapp_phone:'+254711111112',whatsapp_notifications_consent:true,sms_notifications_consent:false,preferred_notification_channel:'whatsapp'});
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='whatsapp'",[whatsappAppointment.id])).rows[0].count,0);
    assert.equal((await call(`/appointments/${whatsappAppointment.id}/status`,{method:'PATCH',token:tokenA,body:{status:'confirmed'}})).status,200);
    const waAppointmentList=await call('/appointments?view=all',{token:tokenA});
    assert.equal(waAppointmentList.data.appointments.find(item=>item.id===whatsappAppointment.id).notification_channel,'whatsapp');
    const waQueued=await pool.query("SELECT id,notification_type,status,payload FROM notifications WHERE appointment_id=$1 AND channel='whatsapp' ORDER BY notification_type",[whatsappAppointment.id]);
    assert.equal(waQueued.rowCount,3);
    assert.ok(waQueued.rows.every(row=>row.status==='queued'));
    assert.deepEqual(new Set(waQueued.rows.map(row=>row.notification_type)),new Set(['booking_confirmation','reminder_24h','reminder_2h']));
    assert.ok(waQueued.rows.every(row=>row.payload.recipient==='+254711111112'));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='sms' AND status='queued'",[whatsappAppointment.id])).rows[0].count,0);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='sms' AND status='cancelled'",[whatsappAppointment.id])).rows[0].count,3);
    await queueWhatsAppNotifications(pool,{businessId:userA.rows[0].business_id,appointmentId:whatsappAppointment.id,type:'confirmation'});
    await queueWhatsAppNotifications(pool,{businessId:userA.rows[0].business_id,appointmentId:whatsappAppointment.id,type:'confirmation'});
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='whatsapp'",[whatsappAppointment.id])).rows[0].count,3);
    const waReminder=waQueued.rows.find(row=>row.notification_type==='reminder_24h');
    const waRetryRow=waQueued.rows.find(row=>row.notification_type==='booking_confirmation');
    await pool.query('UPDATE notifications SET scheduled_at=now() WHERE id=$1',[waReminder.id]);
    await pool.query("UPDATE notifications SET scheduled_at=now()+interval '1 day' WHERE id=$1",[waRetryRow.id]);
    let reminderPayload;
    await processDueWhatsAppNotifications(pool,{async send(payload){reminderPayload=payload;return {providerReference:'wamid.integration.reminder'};}});
    assert.equal(reminderPayload.templateName,'test_reminder');
    assert.equal((await pool.query('SELECT status FROM notifications WHERE id=$1',[waReminder.id])).rows[0].status,'sent');
    await pool.query('UPDATE notifications SET scheduled_at=now() WHERE id=$1',[waRetryRow.id]);
    await processDueWhatsAppNotifications(pool,{async send(){const error=new Error('temporary WhatsApp outage');error.retryable=true;error.outcome='rejected';throw error;}});
    const waRetried=await pool.query('SELECT status,attempt_count,last_error FROM notifications WHERE id=$1',[waRetryRow.id]);
    assert.deepEqual(waRetried.rows[0],{status:'queued',attempt_count:1,last_error:'temporary WhatsApp outage'});
    await pool.query('UPDATE notifications SET scheduled_at=now() WHERE id=$1',[waRetryRow.id]);
    let whatsappSends=0;
    const waAccepted={async send(){whatsappSends++;return {providerReference:'wamid.integration.accepted'};}};
    await processDueWhatsAppNotifications(pool,waAccepted);
    await processDueWhatsAppNotifications(pool,waAccepted);
    const acceptedRow=await pool.query('SELECT status,delivery_status,payload->>\'providerReference\' AS provider_reference FROM notifications WHERE id=$1',[waRetryRow.id]);
    assert.equal(whatsappSends,1);
    assert.deepEqual(acceptedRow.rows[0],{status:'sent',delivery_status:null,provider_reference:'wamid.integration.accepted'});
    const waPermanent=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_2h','whatsapp:permanent-failure-test',now()) RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    await processDueWhatsAppNotifications(pool,{async send(){const error=new Error('template rejected');error.retryable=false;error.outcome='rejected';throw error;}});
    assert.deepEqual((await pool.query('SELECT status,attempt_count,last_error FROM notifications WHERE id=$1',[waPermanent.rows[0].id])).rows[0],{status:'failed',attempt_count:1,last_error:'template rejected'});
    const waUnknown=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_2h','whatsapp:unknown-outcome-test',now()) RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    let unknownSendAttempts=0;
    const unknownAdapter={async send(){unknownSendAttempts++;const error=new Error('HTTP 503; delivery may have been accepted');error.outcome='unknown';error.providerReference='wamid.integration.unknown';throw error;}};
    await processDueWhatsAppNotifications(pool,unknownAdapter);
    await processDueWhatsAppNotifications(pool,unknownAdapter);
    assert.equal(unknownSendAttempts,1);
    assert.deepEqual((await pool.query("SELECT status,attempt_count,last_error,payload->>'providerReference' AS provider_reference FROM notifications WHERE id=$1",[waUnknown.rows[0].id])).rows[0],{status:'unknown',attempt_count:1,last_error:'HTTP 503; delivery may have been accepted',provider_reference:'wamid.integration.unknown'});
    const uncertainHistory=await call(`/appointments/${whatsappAppointment.id}/notifications`,{token:tokenA});
    assert.ok(uncertainHistory.data.notifications.some(item=>item.id===waUnknown.rows[0].id&&item.status==='unknown'&&item.provider_reference==='wamid.integration.unknown'));
    const waUnknownNoId=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_2h','whatsapp:unknown-no-id-test',now()) RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    let noIdAttempts=0;
    const unknownWithoutId={async send(){noIdAttempts++;const error=new Error('socket timed out after dispatch');error.outcome='unknown';throw error;}};
    await processDueWhatsAppNotifications(pool,unknownWithoutId);
    await processDueWhatsAppNotifications(pool,unknownWithoutId);
    assert.equal(noIdAttempts,1);
    assert.deepEqual((await pool.query("SELECT status,attempt_count,payload->>'providerReference' AS provider_reference FROM notifications WHERE id=$1",[waUnknownNoId.rows[0].id])).rows[0],{status:'unknown',attempt_count:1,provider_reference:null});
    const unknownDelivery=await callWhatsAppWebhook({object:'whatsapp_business_account',entry:[{changes:[{value:{statuses:[{id:'wamid.integration.unknown',status:'delivered'}]}}]}]});
    assert.equal(unknownDelivery.status,200);
    assert.deepEqual((await pool.query('SELECT status,delivery_status,last_error FROM notifications WHERE id=$1',[waUnknown.rows[0].id])).rows[0],{status:'sent',delivery_status:'delivered',last_error:null});
    const staleSending=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at,updated_at) VALUES($1,$2,'whatsapp','sending','{}'::jsonb,'reminder_2h','whatsapp:stale-sending-test',now(),now()-interval '11 minutes') RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    let staleResends=0;
    await processDueWhatsAppNotifications(pool,{async send(){staleResends++;return {providerReference:'should-not-send'};}});
    assert.equal(staleResends,0);
    assert.equal((await pool.query('SELECT status FROM notifications WHERE id=$1',[staleSending.rows[0].id])).rows[0].status,'unknown');
    const lateSuccess=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_2h','whatsapp:late-success-test',now()) RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    await processDueWhatsAppNotifications(pool,{async send(){await pool.query("UPDATE notifications SET status='unknown',last_error='worker recovery raced the provider response' WHERE id=$1",[lateSuccess.rows[0].id]);return {providerReference:'wamid.integration.late-success'};}});
    assert.deepEqual((await pool.query("SELECT status,payload->>'providerReference' AS provider_reference FROM notifications WHERE id=$1",[lateSuccess.rows[0].id])).rows[0],{status:'sent',provider_reference:'wamid.integration.late-success'});
    const lateUnknown=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_2h','whatsapp:late-unknown-test',now()) RETURNING id",[userA.rows[0].business_id,whatsappAppointment.id]);
    await processDueWhatsAppNotifications(pool,{async send(){await pool.query("UPDATE notifications SET status='unknown' WHERE id=$1",[lateUnknown.rows[0].id]);const error=new Error('late HTTP 503');error.outcome='unknown';error.providerReference='wamid.integration.late-unknown';throw error;}});
    assert.deepEqual((await pool.query("SELECT status,payload->>'providerReference' AS provider_reference FROM notifications WHERE id=$1",[lateUnknown.rows[0].id])).rows[0],{status:'unknown',provider_reference:'wamid.integration.late-unknown'});
    const verifyWebhook=await fetch(`${origin}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=integration-verify-token&hub.challenge=glowdesk-test`);
    assert.equal(verifyWebhook.status,200);
    assert.equal(await verifyWebhook.text(),'glowdesk-test');
    const rejectedWebhook=await fetch(`${origin}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=glowdesk-test`);
    assert.equal(rejectedWebhook.status,403);
    const badSignature=await fetch(`${origin}/api/webhooks/whatsapp`,{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':'sha256=bad'},body:'{}'});
    assert.equal(badSignature.status,401);
    const deliveryWebhook=await callWhatsAppWebhook({object:'whatsapp_business_account',entry:[{changes:[{value:{statuses:[{id:'wamid.integration.accepted',status:'delivered'}]}}]}]});
    assert.equal(deliveryWebhook.status,200);
    assert.equal((await pool.query('SELECT delivery_status FROM notifications WHERE id=$1',[waRetryRow.id])).rows[0].delivery_status,'delivered');
    const staleDeliveryWebhook=await callWhatsAppWebhook({object:'whatsapp_business_account',entry:[{changes:[{value:{statuses:[{id:'wamid.integration.accepted',status:'sent'}]}}]}]});
    assert.equal(staleDeliveryWebhook.status,200);
    assert.equal((await pool.query('SELECT delivery_status FROM notifications WHERE id=$1',[waRetryRow.id])).rows[0].delivery_status,'delivered');
    const staleFailureWebhook=await callWhatsAppWebhook({object:'whatsapp_business_account',entry:[{changes:[{value:{statuses:[{id:'wamid.integration.accepted',status:'failed',errors:[{title:'late stale callback'}]}]}}]}]});
    assert.equal(staleFailureWebhook.status,200);
    assert.equal((await pool.query('SELECT status,delivery_status FROM notifications WHERE id=$1',[waRetryRow.id])).rows[0].delivery_status,'delivered');
    const moveDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+6)::text AS date")).rows[0].date;
    const moveAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${moveDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    assert.ok(moveAvailability.data.slots.length>0);
    assert.equal((await call(`/appointments/${whatsappAppointment.id}`,{method:'PATCH',token:tokenA,body:{startsAt:new Date(moveAvailability.data.slots[0].starts_at).toISOString()}})).status,200);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND channel='whatsapp' AND notification_type='appointment_update' AND status='queued'",[whatsappAppointment.id])).rows[0].count,1);
    assert.ok((await pool.query("SELECT payload->>'templateName' AS template FROM notifications WHERE appointment_id=$1 AND channel='whatsapp' AND notification_type='appointment_update' AND status='queued'",[whatsappAppointment.id])).rows[0].template==='test_update');
    assert.equal((await call(`/appointments/${whatsappAppointment.id}/status`,{method:'PATCH',token:tokenA,body:{status:'cancelled'}})).status,200);
    const waCancellation=await pool.query("SELECT id,payload->>'templateName' AS template FROM notifications WHERE appointment_id=$1 AND channel='whatsapp' AND notification_type='appointment_update' AND status='queued' ORDER BY created_at DESC LIMIT 1",[whatsappAppointment.id]);
    assert.equal(waCancellation.rows[0].template,'test_cancellation');
    await processDueWhatsAppNotifications(pool,{async send(){return {providerReference:'wamid.integration.cancelled'};}});
    assert.equal((await pool.query('SELECT status FROM notifications WHERE id=$1',[waCancellation.rows[0].id])).rows[0].status,'sent');
    const thankYouDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+5)::text AS date")).rows[0].date;
    const thankYouAvailability=await call(`/public/${userA.rows[0].slug}/availability?date=${thankYouDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const thankYouBooking=await call(`/public/${userA.rows[0].slug}/appointments`,{method:'POST',body:{serviceId:serviceA.data.service.id,staffId,startsAt:new Date(thankYouAvailability.data.slots[0].starts_at).toISOString(),customer:{name:'Thank You Client',phone:'+254700000013'},whatsappNotificationsConsent:true,preferredNotificationChannel:'whatsapp'}});
    assert.equal(thankYouBooking.status,201);
    const thankYouAppointment=(await pool.query('SELECT id,customer_id FROM appointments WHERE reference=$1 AND business_id=$2',[thankYouBooking.data.appointment.reference,userA.rows[0].business_id])).rows[0];
    assert.equal((await call(`/appointments/${thankYouAppointment.id}/status`,{method:'PATCH',token:tokenA,body:{status:'confirmed'}})).status,200);
    await pool.query("UPDATE appointments SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[thankYouAppointment.id]);
    assert.equal((await call(`/appointments/${thankYouAppointment.id}/status`,{method:'PATCH',token:tokenA,body:{status:'completed'}})).status,200);
    const thankYouRow=await pool.query("SELECT id,payload->>'templateName' AS template FROM notifications WHERE appointment_id=$1 AND channel='whatsapp' AND notification_type='thank_you' AND status='queued'",[thankYouAppointment.id]);
    assert.equal(thankYouRow.rowCount,1);
    assert.equal(thankYouRow.rows[0].template,'test_thank_you');
    await processDueWhatsAppNotifications(pool,{async send(){return {providerReference:'wamid.integration.thanks'};}});
    assert.equal((await pool.query('SELECT status FROM notifications WHERE id=$1',[thankYouRow.rows[0].id])).rows[0].status,'sent');
    // Keep this isolated notification fixture outside the later dashboard date windows.
    await pool.query("UPDATE appointments SET starts_at=now()-interval '10 days 2 hours',ends_at=now()-interval '10 days 1 hour',completed_at=now()-interval '10 days' WHERE id=$1",[thankYouAppointment.id]);
    for(const [index,text] of ['STOP','UNSUBSCRIBE','OPT OUT'].entries()){
      await pool.query('UPDATE customers SET whatsapp_notifications_consent=true WHERE id=$1',[thankYouAppointment.customer_id]);
      const idempotencyKey=`whatsapp:optout-test:${index}`;
      const queuedOptOut=await pool.query("INSERT INTO notifications(business_id,appointment_id,channel,status,payload,notification_type,idempotency_key,scheduled_at) VALUES($1,$2,'whatsapp','queued','{}'::jsonb,'reminder_24h',$3,now()) RETURNING id",[userA.rows[0].business_id,thankYouAppointment.id,idempotencyKey]);
      const optOutWebhook=await callWhatsAppWebhook({object:'whatsapp_business_account',entry:[{changes:[{value:{messages:[{from:'254700000013',text:{body:text}}]}}]}]});
      assert.equal(optOutWebhook.status,200);
      assert.equal((await pool.query('SELECT whatsapp_notifications_consent,sms_notifications_consent FROM customers WHERE id=$1',[thankYouAppointment.customer_id])).rows[0].whatsapp_notifications_consent,false);
      assert.equal((await pool.query('SELECT status FROM notifications WHERE id=$1',[queuedOptOut.rows[0].id])).rows[0].status,'cancelled');
    }
    const whatsappHistory=await call(`/appointments/${whatsappAppointment.id}/notifications`,{token:tokenA});
    assert.ok(whatsappHistory.data.notifications.some(item=>item.channel==='whatsapp'&&item.notification_type==='booking_confirmation'&&item.delivery_status==='delivered'));
    assert.ok(whatsappHistory.data.notifications.some(item=>item.channel==='whatsapp'&&item.status==='failed'&&item.last_error==='template rejected'));
    const thankYouHistory=await call(`/appointments/${thankYouAppointment.id}/notifications`,{token:tokenA});
    assert.ok(thankYouHistory.data.notifications.some(item=>item.channel==='whatsapp'&&item.notification_type==='thank_you'&&item.status==='sent'));
    await pool.query('DELETE FROM appointments WHERE id=ANY($1::uuid[])',[[whatsappAppointment.id,thankYouAppointment.id]]);
    const rescheduleAvailability = await call(`/public/${userA.rows[0].slug}/availability?date=${date}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const rescheduleSlot = rescheduleAvailability.data.slots.find(s => new Date(s.starts_at) > new Date(manualSlot.starts_at));
    assert.ok(rescheduleSlot);
    assert.equal((await call(`/appointments/${appointmentId}`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        startsAt: new Date(rescheduleSlot.starts_at).toISOString()
      }
    })).status, 200);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND notification_type IN ('reminder_24h','reminder_2h') AND status='cancelled'", [appointmentId])).rows[0].count, 2);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND notification_type IN ('reminder_24h','reminder_2h') AND status='queued'", [appointmentId])).rows[0].count, 2);
    assert.equal((await call(`/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'cancelled'
      }
    })).status, 200);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM notifications WHERE appointment_id=$1 AND notification_type IN ('reminder_24h','reminder_2h') AND status='cancelled'", [appointmentId])).rows[0].count, 4);
    assert.equal((await call(`/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'confirmed'
      }
    })).status, 409);
    // Analytics only counts completed appointments whose scheduled date is in the past.
    await pool.query("UPDATE appointments SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1 AND business_id=$2", [manualAppointment.data.appointment.id, userA.rows[0].business_id]);
    const completed = await call(`/appointments/${manualAppointment.data.appointment.id}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'completed',
        actualAmountPaidKes: 3200
      }
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.data.appointment.actual_amount_paid_kes, 3200);
    const lifecycle = await pool.query('SELECT confirmed_at,confirmed_by_user_id,completed_at,completed_by_user_id,actual_amount_paid_kes FROM appointments WHERE id=$1 AND business_id=$2', [manualAppointment.data.appointment.id, userA.rows[0].business_id]);
    assert.ok(lifecycle.rows[0].confirmed_at && lifecycle.rows[0].completed_at);
    assert.equal(lifecycle.rows[0].confirmed_by_user_id, regA.data.user.id);
    assert.equal(lifecycle.rows[0].completed_by_user_id, regA.data.user.id);
    assert.equal(lifecycle.rows[0].actual_amount_paid_kes, 3200);
    assert.equal((await call(`/appointments/${manualAppointment.data.appointment.id}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'no_show'
      }
    })).status, 409);
    const noShowDate=(await pool.query("SELECT ((now() AT TIME ZONE 'Africa/Nairobi')::date+3)::text AS date")).rows[0].date;
    const nextAvailable = await call(`/public/${userA.rows[0].slug}/availability?date=${noShowDate}&serviceId=${serviceA.data.service.id}&staffId=${staffId}`);
    const noShowSlot = nextAvailable.data.slots[0];
    assert.ok(noShowSlot);
    const noShowBooking = await call('/appointments', {
      method: 'POST',
      token: tokenA,
      body: {
        customerId: customer.data.customer.id,
        serviceId: serviceA.data.service.id,
        staffId,
        startsAt: new Date(noShowSlot.starts_at).toISOString()
      }
    });
    assert.equal(noShowBooking.status, 201);
    await pool.query("UPDATE appointments SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1 AND business_id=$2", [noShowBooking.data.appointment.id, userA.rows[0].business_id]);
    assert.equal((await call(`/appointments/${noShowBooking.data.appointment.id}/status`, {
      method: 'PATCH',
      token: tokenA,
      body: {
        status: 'no_show'
      }
    })).status, 200);
    assert.equal((await call(`/services/${serviceA.data.service.id}`, {
      method: 'DELETE',
      token: tokenA
    })).status, 204);
    const dashboard = await call('/dashboard/stats', {
      token: tokenA
    });
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.data.stats.completed_today, 1);
    const expectedRevenueCheck=await pool.query("SELECT COALESCE(sum(s.price_kes),0)::int AS revenue FROM appointments a JOIN services s ON s.id=a.service_id AND s.business_id=a.business_id JOIN businesses b ON b.id=a.business_id WHERE a.business_id=$1 AND a.status='confirmed' AND a.starts_at>now() AND a.starts_at<((date_trunc('day',now() AT TIME ZONE b.timezone)+interval '7 days') AT TIME ZONE b.timezone)",[userA.rows[0].business_id]);
    assert.equal(dashboard.data.stats.expected_revenue,expectedRevenueCheck.rows[0].revenue);
    const appointmentCountCheck=await pool.query("SELECT count(*)::int AS count FROM appointments a JOIN businesses b ON b.id=a.business_id WHERE a.business_id=$1 AND a.starts_at>=date_trunc('day',now() AT TIME ZONE b.timezone) AT TIME ZONE b.timezone AND a.starts_at<(date_trunc('day',now() AT TIME ZONE b.timezone)+interval '1 day') AT TIME ZONE b.timezone AND a.status<>'cancelled'",[userA.rows[0].business_id]);
    assert.equal(dashboard.data.stats.appointments_today,appointmentCountCheck.rows[0].count);
    const tenantDashboard=await call('/dashboard/stats',{token:tokenB});
    assert.equal(tenantDashboard.data.stats.expected_revenue,0);
    const analytics7d = await call('/dashboard/analytics?period=7d', { token: tokenA });
    assert.equal(analytics7d.status, 200);
    assert.equal(analytics7d.data.days.length, 7);
    assert.equal(analytics7d.data.days.reduce((sum, day) => sum + Number(day.revenue), 0), 3200);
    assert.equal(analytics7d.data.days.reduce((sum, day) => sum + Number(day.completed), 0), 1);
    assert.equal(analytics7d.data.days.reduce((sum, day) => sum + Number(day.no_show), 0), 1);
    assert.equal(analytics7d.data.popular_services[0].name, 'Silk Press');
    assert.equal(analytics7d.data.popular_services[0].bookings, 1);
    assert.equal(analytics7d.data.popular_services[0].revenue, 3200);
    const analytics30d = await call('/dashboard/analytics?period=30d', { token: tokenA });
    assert.equal(analytics30d.data.days.length, 30);
    const analytics12m = await call('/dashboard/analytics?period=12m', { token: tokenA });
    assert.equal(analytics12m.data.days.length, 12);
    assert.equal(analytics12m.data.days.reduce((sum, day) => sum + Number(day.revenue), 0), 3200);
    const tenantAnalytics = await call('/dashboard/analytics?period=7d', { token: tokenB });
    assert.equal(tenantAnalytics.status, 200);
    assert.deepEqual(tenantAnalytics.data.popular_services, []);
    assert.equal(tenantAnalytics.data.days.reduce((sum, day) => sum + Number(day.revenue), 0), 0);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (authServer?.listening) await new Promise(resolve => authServer.close(resolve));
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${authSchema}" CASCADE`).catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end();
  }
}, {
  timeout: 90000
});


# GlowDesk

GlowDesk is a salon operations starter built with React, Vite, Express and PostgreSQL. The production database is Neon. Frontend hosting is Vercel and the API is a Render Web Service.

## Requirements

- Node.js 20 or newer and npm
- A Neon PostgreSQL project for a real database

## Local development

1. Copy `backend/.env.example` to `backend/.env`. Set the development pooled `DATABASE_URL`, direct `DATABASE_URL_UNPOOLED`, a unique random `JWT_SECRET` of at least 32 characters, and `DB_SSL=true` for Neon. Set `DB_FORCE_IPV4=true` only for runtimes without a usable IPv6 route to Neon; it constrains socket DNS to IPv4 while retaining TLS hostname verification. Keep production credentials separate from local values.
2. Apply the schema with `npm run db:migrate`.
3. Optionally seed the dedicated development database. Set `ALLOW_DEMO_SEED=true` and `DEMO_SEED_TARGET=<exact-host>/<database>` in `backend/.env`, then run `npm run --workspace backend seed`. The seed command refuses to run outside `NODE_ENV=development` and checks the explicit target string.
4. Copy `frontend/.env.example` to `frontend/.env.local` and set `VITE_API_URL=http://localhost:4000` and the branch's public `VITE_NEON_AUTH_URL`.
5. Run `npm install`, then `npm run dev`. Vite serves on port 5173 and Express on port 4000.

Never put database URLs, JWT secrets, or other private credentials in `VITE_*` values. Vite values are bundled into browser JavaScript.

## Neon database

Create separate Neon projects or branches for development and production. Use the pooled connection string for the API runtime (`DATABASE_URL`) and the direct connection string for migrations (`DATABASE_URL_UNPOOLED`). Set `DB_SSL=true`. `DB_FORCE_IPV4=true` is an opt-in runtime workaround for networks that cannot connect over IPv6; it keeps normal DNS and TLS certificate verification. The API uses a small connection pool sized for serverless Postgres. Schema changes are in `backend/src/db/migrations` and are recorded in `schema_migrations`; applying the migration more than once is safe. Run `npm run db:migrate` against the intended branch before deploying code that depends on a new schema. Back up production data and review migrations before applying them.

The migrations create tenant-scoped tables, foreign keys, supporting indexes and a PostgreSQL exclusion constraint against overlapping active bookings for the same staff member. Verified Neon Auth registration creates a business and owner membership in one transaction. Protected routes derive the business id from the authenticated membership; clients cannot select a tenant by sending a `business_id`.

Migration `002_integrity_indexes.sql` adds a unique one-schedule-per-weekday index and the active-appointment overlap constraint. Before applying it to any database with existing data, check that no staff member has duplicate weekday schedules and no active appointments overlap. The migration is transactional and will stop without deleting data if either constraint cannot be added.

## Render API

Create a Render Web Service from this repository with root directory `.` and use:

- Build command: `npm install && npm --workspace frontend run build`
- Start command: `npm start`
- Health check path: `/api/health`

`backend/render.yaml` contains the same service settings. Configure these environment values in Render:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Neon pooled connection string |
| `DB_SSL` | `true` |
| `JWT_SECRET` | At least 32 random characters; store only in Render |
| `CLIENT_URL` | Exact Vercel site origin, e.g. `https://glowdesk.vercel.app` |
| `CORS_ORIGINS` | Optional comma-separated extra approved origins |
| `NEON_AUTH_BASE_URL` | Managed Auth URL for the same Neon branch |
| `NEON_AUTH_JWKS_URL` | That branch's `/.well-known/jwks.json` URL |

Render supplies `PORT`. The API binds to `0.0.0.0` and uses that port. CORS allows only `CLIENT_URL` and explicit `CORS_ORIGINS` entries. Add your production custom frontend domain to both values after configuring it. Local origins should only be listed in development settings.

## Vercel frontend

Import the repository in Vercel and set the project root to `frontend` (or configure the monorepo frontend root in the Vercel project settings). Build command: `npm run build`; output directory: `dist`; install command: `npm install`. Set `VITE_API_URL` to the Render service origin, such as `https://glowdesk-api.onrender.com` (no trailing slash). `frontend/vercel.json` rewrites SPA routes to `index.html` so direct navigation and refreshes work.

Set `VITE_NEON_AUTH_URL` to the branch's public Managed Auth base URL. Auth URLs are public; database URLs, API secrets and private keys must never be placed in Vite variables. Add the exact Vercel origin as a trusted Neon Auth domain with `neon neon-auth domain add https://your-site.example`.

## Custom domains and HTTPS

Vercel and Render provide HTTPS for their default hostnames. To use custom domains, add the frontend domain in Vercel and follow the DNS records shown in its Domains settings. Add an API subdomain (for example `api.example.com`) in Render and configure the DNS record Render specifies. Wait for certificate issuance, then set Vercel `VITE_API_URL=https://api.example.com`, set Render `CLIENT_URL=https://www.example.com` (or the chosen frontend origin), add any other approved frontend origin to `CORS_ORIGINS`, and redeploy both services. Keep all production traffic on HTTPS.

## Available API routes

Neon Managed Auth powers frontend signup and login. The backend accepts its short-lived EdDSA JWTs only after validating them against the configured branch JWKS, issuer and audience, then resolves the local business membership.

- `GET /api/health` Ã¢â‚¬â€ service and database readiness
- `POST /api/auth/register` Ã¢â‚¬â€ create an owner and salon
- `POST /api/auth/login`, `GET /api/auth/me` Ã¢â‚¬â€ JWT-based API session
- `GET /api/services`, `GET /api/appointments` Ã¢â‚¬â€ authenticated, tenant-scoped data
- `GET /api/dashboard/stats` Ã¢â‚¬â€ tenant-scoped dashboard metrics and activity
- `PATCH /api/appointments/:id/status`, `PATCH /api/appointments/:id` Ã¢â‚¬â€ status update and schedule-checked rescheduling
- `GET /api/appointments/:id/notifications`, `GET|PUT /api/settings/notifications`, `GET|PUT /api/settings/whatsapp` Ã¢â‚¬â€ tenant-scoped delivery history and owner channel preferences
- `GET|PUT /api/settings/booking` Ã¢â‚¬â€ tenant-scoped booking window preferences
- `GET /api/public/:slug`, `GET /api/public/:slug/availability`, `POST /api/public/:slug/appointments` Ã¢â‚¬â€ public salon details, live availability and booking
- `POST /api/members/invitations`, `POST /api/auth/accept-invitation` Ã¢â‚¬â€ expiring, single-use salon invitations
- `/api/customer/*` Ã¢â‚¬â€ verified customer profile, explicitly claimed guest history and salon-scoped appointment actions

## Workspace roles and access control

The API checks roles for protected routes; hiding navigation is only a usability aid. Missing or unsupported roles are denied. Salon data is scoped to the selected business membership, which the server validates on every request. Users who belong to more than one salon can switch workspaces in the app.

| Capability | Owner | Staff |
| --- | --- | --- |
| Dashboard and revenue analytics | Full | Denied |
| Appointments | All salon appointments and actions | Only appointments assigned to the linked staff profile; may perform permitted actions |
| Customer directory and management | Full | Denied; assigned appointment views include only the customer name and phone needed to provide the service |
| Services, staff profiles, service assignments and schedules | Full | Denied |
| Booking limits | Full | Denied |
| SMS and WhatsApp settings | Full | Denied |
| Member invitations, staff-login links and access removal | Full | Denied |
| Ownership-sensitive operations | Owner only | Denied |

GlowDesk has only two active salon roles: OWNER and STAFF. Owner membership cannot be changed or removed through member-management endpoints. A user can own only one independent salon workspace, enforced by a partial unique database index and idempotent, serialized onboarding. Staff can have memberships in multiple salons and can own one salon independently of those staff memberships. A salon owner invites only an assigned staff login from **Staff & hours**. Invitations are tied to the exact verified email, expire after seven days, are single-use and grant access only to that salon. The owner shares the generated invitation URL; GlowDesk does not send invitation email. Accepting an invitation never creates a salon. Staff profiles remain independent of login accounts until an owner assigns one through an invitation. Users with multiple salon memberships can switch only among businesses where they have an explicit membership.
Staff must be mapped to exactly one profile in the salon. API access fails closed if this mapping is absent. Staff appointment endpoints filter by that profile, omit payment, email and provider-history fields, and return not-found for appointment IDs outside the staff assignment or salon. The assignment table uses tenant-composite foreign keys so it cannot point into another salon.

Customer accounts are optional and separate from salon members. `/customer` uses the same verified Neon Auth identity provider but creates a `customer_accounts` record, never a `business_members` membership. Guest bookings remain available at `/book/:slug`. A customer must explicitly claim a booking using its salon slug, booking reference and the same verified email stored on the guest record; phone number alone cannot expose history. Each customer profile can be linked to only one customer account per salon. Claimed history and reschedule/cancel operations are tenant-scoped. Customer cancellation and rescheduling require 24 hours' notice by default; `booking_rules.customerCancellationHours` can override it. Customer SMS and WhatsApp preferences remain independent.

## Email verification and password recovery

GlowDesk uses the existing Neon Managed Better Auth provider. In the Neon project's **Settings Ã¢â€ â€™ Better Auth**, enable **Sign-up with Email** and **Verify at Sign-up**. Verification codes work with Neon's shared email provider; verification links require a configured custom email provider. The app uses the installed `@neon/neon-js` 0.10.2 client methods `signUp.email`, `sendVerificationEmail`, `emailOtp.verifyEmail`, `requestPasswordReset`, `resetPassword`, `getSession` and `signOut`. The API validates the EdDSA session JWT and checks `neon_auth.user."emailVerified"` in the same branch before allowing workspace access or creating a salon. A browser-side flag cannot grant workspace access. GlowDesk applies a one-minute resend limit per client IP; Neon Auth also controls its own send-verification endpoint.

Local callback routes are `http://localhost:5173/verify-email` and `http://localhost:5173/reset-password`; Neon preconfigures localhost origins. For production, add the exact `https://<frontend-domain>` origin to the production Auth branch's trusted domains, then use `https://<frontend-domain>/verify-email` and `https://<frontend-domain>/reset-password` as the callback URLs after the domain is selected. Password reset links expire after one hour; verification codes and links expire after 15 minutes. Reset tokens are consumed by Neon Auth and are removed from browser history on entry to GlowDesk's reset screen. Enable **Revoke sessions on password reset** in Neon Auth if all other active sessions should be ended after a password change.

For real delivery, enable email sign-in and **Verify at Sign-up** on the development Auth branch. Neon's shared email provider supports verification codes and password-reset emails. Verification links need a custom email provider; a custom sender can use SMTP or an email webhook. Keep provider credentials in Neon Auth/server configuration, never in `VITE_*`. Automated tests stub SDK calls and do not send email. Email delivery has not been verified against a real inbox.

## Frontend workspace

- `/register` signs up through Neon Managed Auth; after provider verification the first salon owner and business mapping are created. `/login` restores verified Neon sessions; logout signs out of Neon. Legacy API sessions remain supported only when Neon Auth is not configured.
- `/` loads dashboard counts, today's schedule, revenue and recent booking activity from authenticated API routes.
- `/appointments` shows appointment lifecycle states, actual collection amounts, SMS delivery state, confirmation, completion, no-show, cancellation and API-validated rescheduling.
- `/customers` provides search, customer details and history, plus create and edit.
- `/services` provides create, edit and deactivate.
- `/staff` provides team profiles, service assignments, active state and weekly working schedules.
- `/book/:slug` is public and gets services, staff and availability from the API. The slot list is not generated in the browser; bookings remain pending until the salon confirms them.
- `/customer` is an optional customer portal for profile and notification preferences, verified guest-booking claims, booking history, and permitted reschedule/cancel actions.
- `/accept-invite` accepts an owner-generated invitation after the invited email is verified; invitation links are single-use and expire after seven days.
- `/settings/notifications` controls appointment SMS and reminder timing. Public customers must opt in to service SMS; marketing messages are not sent.

## Appointment SMS notifications

Apply migration `004_appointment_lifecycle_notifications.sql` with `npm run db:migrate` before running the updated API. The server polls its tenant-scoped PostgreSQL outbox independently of dashboard traffic. Without provider credentials, eligible messages remain queued and the API reports the provider as unconfigured; no delivery is claimed. To use the Africa's Talking adapter, configure these server-only variables in `backend/.env` locally or the backend host's environment:

```text
SMS_PROVIDER=africastalking
AT_USERNAME=your-provider-username
AT_API_KEY=your-provider-api-key
AT_SENDER_ID=your-registered-sender-id
AT_API_URL=                         # optional; sandbox is used outside production
NOTIFICATION_POLL_INTERVAL_MS=30000 # optional
```

Salon owners enable SMS and reminders in Notifications settings. Customers must consent on the public booking form. Delivery uses queued/sending/sent/failed/cancelled states, unique outbox keys, `SKIP LOCKED` worker claims, and bounded retries for explicit temporary provider responses. A worker interruption during an in-flight request is marked failed for review rather than blindly resent, since the provider may already have accepted it.

## WhatsApp notifications and booking limits

Apply migrations `005_booking_limits.sql` and `006_whatsapp_notifications.sql` before using these settings. Booking limits use the salon timezone, default to a 30-day maximum window and a two-hour minimum notice, and can be changed to 7, 14, 30, 60 or 90 days in Settings. Past times remain unavailable. Existing appointments are not changed by a new limit.

WhatsApp uses the existing PostgreSQL notification outbox and worker. A booking stays pending until salon staff confirms it. Customers separately opt into WhatsApp and SMS, select a preferred channel, and can provide a different WhatsApp number. The system sends only through the preferred channel with active consent; it never sends both channels automatically. WhatsApp confirmations, reminders, reschedule/cancellation updates and completion thank-you messages use approved utility templates. Reminder timing is configurable. Messages are not free; Meta pricing depends on market and message category.

To enable Meta WhatsApp Cloud API, create a Meta business app, add WhatsApp, register and verify a sending phone number, obtain a long-lived access token, and configure the webhook at `https://<api-host>/api/webhooks/whatsapp`. Subscribe the webhook to message status updates and inbound messages, use the app secret for signature verification, and set the verify token in the server environment. Customers can reply `STOP`, `UNSUBSCRIBE` or `OPT OUT` to withdraw WhatsApp consent; queued WhatsApp notifications for the matching number are cancelled. Create and get approval for utility templates in the configured language. The templates must accept six body text parameters in this order: customer name, salon name, service, local date, local time, booking reference. Add these server-only values to the API host:

```text
WHATSAPP_ACCESS_TOKEN=...
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_APP_SECRET=...
WHATSAPP_WEBHOOK_VERIFY_TOKEN=...
WHATSAPP_TEMPLATE_LANGUAGE=en_US
WHATSAPP_TEMPLATE_CONFIRMATION=<approved-confirmation-template-name>
WHATSAPP_TEMPLATE_REMINDER=<approved-reminder-template-name>
WHATSAPP_TEMPLATE_THANK_YOU=<approved-thank-you-template-name>
WHATSAPP_TEMPLATE_CANCELLATION=<approved-cancellation-template-name>
WHATSAPP_TEMPLATE_UPDATE=<approved-reschedule-template-name>
WHATSAPP_API_VERSION=v27.0
```

Keep tokens and the app secret only in backend environment variables. Configure the salon to enable WhatsApp after setup. If the provider or any required template is missing, the Settings page reports it as unconfigured and the system does not claim delivery. Meta business verification, phone registration, webhook subscription and template approval need external setup and manual verification.

### WhatsApp uncertain-send reconciliation

The worker retries only sends the adapter can identify as rejected and safe to retry (currently Meta HTTP 429, or a transport error explicitly marked `requestSent=false`). A timeout after dispatch, an HTTP 5xx, a successful response without a message ID, or a worker crash while a send is in progress is recorded as `unknown`. Unknown rows are not selected for automatic delivery again. When an unknown row has a provider message ID, a signed WhatsApp status callback resolves it to `sent` or `failed`; `delivered` and `read` callbacks are recorded separately. A timeout with no provider ID may need manual reconciliation.

Operators should check unknown WhatsApp rows and use the provider message ID to find the send in Meta logs. If there is no ID, compare the destination, template, appointment reference and attempt time against Meta's message activity and inbound status callbacks. Do not retry while acceptance remains uncertain. If Meta confirms delivery, retain the row as delivered (the callback normally does this automatically). If Meta confirms that no message was accepted, an operator may requeue that same row after recording the evidence and authorizing the retry; if Meta cannot determine the outcome, leave it `unknown` and contact the recipient through the salon's approved process.

```sql
SELECT n.id, a.reference AS appointment_reference, n.notification_type,
       n.attempt_count, n.updated_at, n.last_error,
       n.payload->>'recipient' AS recipient,
       n.payload->>'providerReference' AS provider_message_id
FROM notifications n
JOIN appointments a ON a.id=n.appointment_id AND a.business_id=n.business_id
WHERE n.channel='whatsapp' AND n.status='unknown'
ORDER BY n.updated_at;
```

Only after confirming non-acceptance with Meta, requeue the specific notification row in a transaction and preserve the operator/evidence in `last_error`:

```sql
UPDATE notifications
SET status='queued', scheduled_at=now(),
    last_error='Operator <name> verified non-acceptance in Meta at <time>; retry authorized',
    updated_at=now()
WHERE id='<notification-uuid>' AND channel='whatsapp' AND status='unknown';
```

If Meta instead confirms delivery but no matching callback can be applied (for example, the response had no message ID), record that evidence directly on the same row:

```sql
UPDATE notifications
SET status='sent', delivery_status='delivered',
    sent_at=COALESCE(sent_at,now()),
    last_error='Operator <name> confirmed delivery in Meta at <time>',
    updated_at=now()
WHERE id='<notification-uuid>' AND channel='whatsapp' AND status='unknown';
```

If the update affects no row, stop and re-check its current status. This procedure does not provide exactly-once delivery; it prevents automatic retries when the external result cannot be established.

Migration `009_customer_accounts.sql` adds isolated customer-account links and expiring member invitations. Run frontend helper tests with `npm --workspace frontend test`; backend unit and integration tests with `npm --workspace backend test`. The PostgreSQL suite skips unless `TEST_DATABASE_URL`, `TEST_DATABASE_ISOLATED=true`, and `TEST_DATABASE_CONFIRM=<host>/<database>` are set. Prefer a disposable development Neon test branch/database. When policy requires the existing development branch only, set `TEST_DATABASE_ISOLATED_SCHEMA=true`; the suite generates unique app/auth schemas, applies migrations there, and drops those schemas in cleanup without writing fixtures to `public`. Confirm the Neon CLI selects `development`, and set the confirmation string to exactly `host/database`. Set `TEST_DB_SSL=true` for Neon. It applies the real migrations twice and tests registration, tenant isolation, booking privacy, staff invitation acceptance, verified customer history claims, cross-tenant appointment access, concurrent conflict prevention, rescheduling, notification scheduling/retries and dashboard queries.

The API returns bearer tokens; production deployments must use HTTPS. M-Pesa transactions are not enabled. Payment schema tracks status only and does not process payments. Neon Auth email delivery and production callback domains must be configured and inbox-tested before relying on account verification or recovery.

## Production configuration checks

Run `npm run build` to build the frontend and perform backend syntax checks. Check the deployed API with `GET /api/health`, then load the Vercel site and confirm the browser requests the Render `VITE_API_URL`, not localhost. For first-owner setup, call `/api/auth/register` over HTTPS. Do not seed demonstration customers or appointments into production.

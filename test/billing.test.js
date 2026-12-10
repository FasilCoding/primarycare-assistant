// Billing: trial, active-patient counting per billing cycle, trial extension, automatic
// conversion, invoicing and payment via the development payment simulator. Synthetic data only.
import {
  startServer, stopServer, createPractice, staffClient, createIntake, patientStart, client, sys, resetLimits, nextPhone, baseUrl, totp, PASSWORD,
} from './helpers.js';
const { test, before, after, beforeEach } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const crypto = await import('node:crypto');
const { hashPassword, encrypt, newTotpSecret } = await import('../src/lib/crypto.js');
const billing = await import('../src/services/billing.js');
const { StripeProvider } = await import('../src/services/payments.js');
const { config } = await import('../src/config.js');

let P, fd, nurse, doc, admin, platform;

async function platformClient() {
  const secret = newTotpSecret();
  const email = `platform.${Date.now()}@example.test`;
  await sys((q) => q(`insert into core.platform_admins (name, email, password_hash, mfa_secret_enc, mfa_enabled) values ('Plat', $1, $2, $3, true)`,
    [email, hashPassword(PASSWORD), encrypt(secret)]));
  const c = client();
  assert.equal((await c.post('/api/platform/login', { email, password: PASSWORD })).status, 200);
  assert.equal((await c.post('/api/platform/mfa', { code: totp(secret) })).status, 200);
  c.setCsrf((await c.get('/api/platform/me')).body.csrf);
  return c;
}

/** Practice admin adds a card through the dev checkout page; outcome 'card' | 'declining_card'. */
async function addCard(adminClient, outcome = 'card') {
  const r = await adminClient.post('/api/admin/billing/checkout', {});
  assert.equal(r.status, 200, r.text);
  const path = new URL(r.body.url).pathname;
  const page = await fetch(baseUrl + path);
  assert.equal(page.status, 200);
  const done = await fetch(baseUrl + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `outcome=${outcome}` });
  assert.equal(done.status, 303);
  const sessionId = new URL(done.headers.get('location')).searchParams.get('billing_session');
  const c = await adminClient.post('/api/admin/billing/checkout/confirm', { sessionId });
  assert.equal(c.body.ok, true, c.text);
}

const acct = (practiceId) => sys((q) => q.one(`select * from core.billing_accounts where practice_id = $1`, [practiceId]));

before(async () => {
  await startServer();
  P = await createPractice('Billing Practice');
  fd = await staffClient(P.users.front_desk, P.practiceId);
  nurse = await staffClient(P.users.nurse, P.practiceId);
  doc = await staffClient(P.users.physician, P.practiceId);
  admin = await staffClient(P.users.practice_admin, P.practiceId);
  platform = await platformClient();
});
after(stopServer);
beforeEach(() => resetLimits());

test('a practice starts on a 30-day free trial and every staff role sees the days remaining', async () => {
  for (const c of [fd, nurse, doc, admin]) {
    const me = (await c.get('/api/auth/me')).body;
    assert.equal(me.billing.status, 'trialing');
    assert.equal(me.billing.trialDaysRemaining, 30);
  }
  const b = (await admin.get('/api/admin/billing')).body;
  assert.equal(b.status, 'trialing');
  assert.equal(b.estimatedChargeCents, 0);
  assert.equal(b.paymentMethodReady, false);
});

test('only practice admins can see billing', async () => {
  assert.equal((await fd.get('/api/admin/billing')).status, 403);
  assert.equal((await nurse.get('/api/admin/billing')).status, 403);
  assert.equal((await fd.post('/api/admin/billing/checkout', {})).status, 403);
});

test('active patients: distinct verified patients in the billing cycle', async () => {
  const phone = nextPhone();
  // Patient 1 starts an intake
  const s1 = await createIntake(fd, { name: 'Casey Billing', phone });
  await patientStart(s1.token, s1.last4);
  // Same patient again (same name + phone) -> still one active patient
  const r = await fd.post('/api/staff/sessions', { name: 'Casey Billing', phone, smsConsent: true, readBackConfirmed: true, overrideDuplicate: true });
  assert.equal(r.status, 201);
  const { devOutbox } = await import('../src/services/sms.js');
  const token2 = /\/i\/([A-Za-z0-9_-]+)/.exec(devOutbox[0].body)[1];
  await patientStart(token2, s1.last4);
  // Patient 2 starts; patient 3 only receives a link (not counted)
  const s2 = await createIntake(fd, { name: 'Drew Billing' });
  await patientStart(s2.token, s2.last4);
  await createIntake(fd, { name: 'Ellis Notstarted' });

  const b = (await admin.get('/api/admin/billing')).body;
  assert.equal(b.activePatients, 2);
  const overview = (await platform.get('/api/platform/billing')).body;
  const row = overview.practices.find((p) => p.practiceId === P.practiceId);
  assert.equal(row.activePatients, 2);
  assert.equal(row.status, 'trialing');
});

test('platform admin can extend the trial; staff see the new days remaining', async () => {
  const r = await platform.post(`/api/platform/practices/${P.practiceId}/trial/extend`, { days: 15 });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.trialDaysRemaining, 45);
  assert.equal(r.body.trialExtendedDays, 15);
  assert.equal((await nurse.get('/api/auth/me')).body.billing.trialDaysRemaining, 45);
  assert.equal((await platform.post(`/api/platform/practices/${P.practiceId}/trial/extend`, { days: 0 })).status, 400);
});

test('trial converts automatically: past_due without a card, active with one', async () => {
  const A = await createPractice('No Card Practice');
  const a = await staffClient(A.users.practice_admin, A.practiceId);
  await a.get('/api/admin/billing');
  await sys((q) => q(`update core.billing_accounts set trial_ends_at = now() - interval '1 minute', current_period_end = now() - interval '1 minute' where practice_id = $1`, [A.practiceId]));
  await billing.runBilling();
  let row = await acct(A.practiceId);
  assert.equal(row.status, 'past_due');
  assert.ok(row.subscribed_at);
  assert.equal((await a.get('/api/auth/me')).body.billing.trialDaysRemaining, null);
  // admin adds a card -> active
  await addCard(a, 'card');
  row = await acct(A.practiceId);
  assert.equal(row.status, 'active');
  assert.match(row.payment_method_label, /4242/);
});

test('closing a paid cycle invoices active patients and charges the card', async () => {
  const C = await createPractice('Paying Practice');
  const cfd = await staffClient(C.users.front_desk, C.practiceId);
  const cadmin = await staffClient(C.users.practice_admin, C.practiceId);
  await addCard(cadmin, 'card');
  // trial ends -> active
  await sys((q) => q(`update core.billing_accounts set trial_ends_at = now() - interval '2 days', current_period_end = now() - interval '2 days' where practice_id = $1`, [C.practiceId]));
  await billing.runBilling();
  assert.equal((await acct(C.practiceId)).status, 'active');
  // three patients use the app in the paid cycle
  for (const n of ['Fin One', 'Gale Two', 'Hale Three']) { const s = await createIntake(cfd, { name: n }); await patientStart(s.token, s.last4); }
  assert.equal((await cadmin.get('/api/admin/billing')).body.activePatients, 3);
  await sys((q) => q(`update core.billing_usage set occurred_at = now() - interval '1 day' where practice_id = $1`, [C.practiceId]));
  await sys((q) => q(`update core.billing_accounts set current_period_start = now() - interval '2 days', current_period_end = now() - interval '1 minute' where practice_id = $1`, [C.practiceId]));
  await billing.runBilling();
  const inv = await sys((q) => q.one(`select * from core.billing_invoices where practice_id = $1`, [C.practiceId]));
  assert.equal(inv.active_patients, 3);
  assert.equal(inv.amount_cents, 3 * 200);
  assert.equal(inv.status, 'paid');
  const b = (await cadmin.get('/api/admin/billing')).body;
  assert.equal(b.invoices.length, 1);
  assert.equal(b.activePatients, 0); // new cycle
  // a paying practice's trial cannot be extended
  assert.equal((await platform.post(`/api/platform/practices/${C.practiceId}/trial/extend`, { days: 10 })).status, 409);
});

test('declined card: invoice fails, account past_due; new card + retry recovers', async () => {
  const D = await createPractice('Declined Practice');
  const dfd = await staffClient(D.users.front_desk, D.practiceId);
  const dadmin = await staffClient(D.users.practice_admin, D.practiceId);
  await addCard(dadmin, 'declining_card');
  await sys((q) => q(`update core.billing_accounts set trial_ends_at = now() - interval '2 days', current_period_end = now() - interval '2 days' where practice_id = $1`, [D.practiceId]));
  await billing.runBilling();
  const s = await createIntake(dfd, { name: 'Ivy Declined' }); await patientStart(s.token, s.last4);
  await sys((q) => q(`update core.billing_usage set occurred_at = now() - interval '1 day' where practice_id = $1`, [D.practiceId]));
  await sys((q) => q(`update core.billing_accounts set current_period_start = now() - interval '2 days', current_period_end = now() - interval '1 minute' where practice_id = $1`, [D.practiceId]));
  await billing.runBilling();
  let b = (await dadmin.get('/api/admin/billing')).body;
  assert.equal(b.status, 'past_due');
  assert.equal(b.invoices[0].status, 'failed');
  assert.match(b.invoices[0].failure_reason, /declined/);
  // retry with the same declining card still fails
  const retry = await dadmin.post(`/api/admin/billing/invoices/${b.invoices[0].id}/retry`, {});
  assert.equal(retry.body.status, 'failed');
  // a working card is charged automatically for the failed invoice
  await addCard(dadmin, 'card');
  b = (await dadmin.get('/api/admin/billing')).body;
  assert.equal(b.invoices[0].status, 'paid');
  assert.equal(b.status, 'active');
});

test('platform pricing config is validated and used for new cycles', async () => {
  assert.equal((await platform.put('/api/platform/config/billing_per_active_patient_cents', { value: -5 })).status, 400);
  assert.equal((await platform.put('/api/platform/config/billing_trial_days', { value: 'x' })).status, 400);
  assert.equal((await platform.put('/api/platform/config/billing_trial_days', { value: 14 })).status, 200);
  const E = await createPractice('Short Trial Practice');
  const e = await staffClient(E.users.nurse, E.practiceId);
  assert.equal((await e.get('/api/auth/me')).body.billing.trialDaysRemaining, 14);
  await platform.put('/api/platform/config/billing_trial_days', { value: 30 });
});

test('Stripe webhook signatures are verified', () => {
  const prev = config.billing.stripeWebhookSecret;
  config.billing.stripeWebhookSecret = 'whsec_test_synthetic';
  try {
    const p = new StripeProvider();
    const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: { id: 'in_1' } } });
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_test_synthetic').update(`${t}.${body}`).digest('hex');
    assert.equal(p.verifyWebhook(body, `t=${t},v1=${sig}`).id, 'evt_1');
    assert.equal(p.verifyWebhook(body, `t=${t},v1=${'0'.repeat(64)}`), null);
    assert.equal(p.verifyWebhook(body, `t=${t - 1000},v1=${sig}`), null); // too old
    assert.equal(p.verifyWebhook(body + ' ', `t=${t},v1=${sig}`), null); // tampered
  } finally { config.billing.stripeWebhookSecret = prev; }
});

test('billing cycle month arithmetic clamps to month end', () => {
  assert.equal(billing.addMonth(new Date('2026-01-31T10:00:00Z')).toISOString(), '2026-02-28T10:00:00.000Z');
  assert.equal(billing.addMonth(new Date('2026-12-15T00:00:00Z')).toISOString(), '2027-01-15T00:00:00.000Z');
});

test('detailed usage is platform-admin only; practice admins get patient counts', async () => {
  // practice admin: the detailed usage endpoint no longer exists
  assert.equal((await admin.get('/api/admin/usage')).status, 404);
  const b = (await admin.get('/api/admin/billing')).body;
  assert.equal(typeof b.activePatients, 'number');
  // staff cannot reach the platform endpoint
  assert.equal((await admin.get(`/api/platform/practices/${P.practiceId}/usage`)).status, 401);
  // platform admin: per-practice details on request
  const u = await platform.get(`/api/platform/practices/${P.practiceId}/usage?days=30`);
  assert.equal(u.status, 200, u.text);
  assert.equal(u.body.patients, 2);
  assert.ok(u.body.sessions >= 3);
  assert.ok('sms' in u.body && 'ai' in u.body && 'alerts' in u.body && Array.isArray(u.body.byStatus));
  assert.equal((await platform.get('/api/platform/practices/00000000-0000-4000-8000-000000000000/usage')).status, 404);
});

// Practice subscriptions: free trial -> automatic monthly subscription billed per
// active patient (plus an optional base fee). Prices and the default trial length
// live in core.platform_config and are set by platform administrators.
//
// Definitions
//  - Billing cycle: during the trial, trial start -> trial end. Afterwards, monthly
//    periods starting at the trial end date.
//  - Active patient: a distinct patient who verified and started at least one intake
//    in the billing cycle (recorded in core.billing_usage when the patient verifies).
//  - At trial end the account converts automatically: "active" with a card on file,
//    otherwise "past_due". Each paid period is invoiced and charged when it closes.
//    Billing never blocks intakes or safety features; suspension is a manual
//    platform-admin decision.
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import { notify } from './notifications.js';
import { getPaymentProvider, PaymentUnavailableError } from './payments.js';
import { notFound, conflict, badRequest } from '../lib/http.js';
import { log } from '../lib/http.js';

const DAY = 86_400_000;
const MAX_ATTEMPTS = 5;

export function addMonth(d) {
  const x = new Date(d);
  const day = x.getUTCDate();
  x.setUTCDate(1);
  x.setUTCMonth(x.getUTCMonth() + 1);
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return x;
}

async function cfgInt(q, key, def) {
  const r = await q.one(`select value from core.platform_config where key = $1`, [key]);
  const n = Number(r?.value);
  return Number.isFinite(n) ? Math.round(n) : def;
}

export async function getPricing(q) {
  return {
    trialDays: await cfgInt(q, 'billing_trial_days', config.billing.defaultTrialDays),
    baseFeeCents: await cfgInt(q, 'billing_base_fee_cents', 0),
    perActivePatientCents: await cfgInt(q, 'billing_per_active_patient_cents', 200),
    currency: config.billing.currency,
  };
}

/** Get (or lazily create) a practice's billing account; new accounts start a trial now. */
export async function ensureAccount(q, practiceId) {
  const existing = await q.one(`select * from core.billing_accounts where practice_id = $1`, [practiceId]);
  if (existing) return existing;
  const { trialDays } = await getPricing(q);
  const now = new Date();
  const end = new Date(now.getTime() + trialDays * DAY);
  await q(`insert into core.billing_accounts (practice_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end, provider)
           values ($1,'trialing',$2,$3,$2,$3,$4) on conflict (practice_id) do nothing`, [practiceId, now, end, getPaymentProvider().name]);
  return q.one(`select * from core.billing_accounts where practice_id = $1`, [practiceId]);
}

export async function countActivePatients(q, practiceId, from, to) {
  const r = await q.one(`select count(distinct patient_id)::int as n from core.billing_usage
                         where practice_id = $1 and occurred_at >= $2 and occurred_at < $3`, [practiceId, from, to]);
  return r.n;
}

/** Called when a patient verifies and starts an intake (idempotent per session). */
export async function recordUsage(q, practiceId, patientId, sessionId) {
  if (!patientId) return;
  await q(`insert into core.billing_usage (practice_id, patient_id, session_id) values ($1,$2,$3) on conflict (session_id) do nothing`,
    [practiceId, patientId, sessionId]);
}

export function trialDaysRemaining(a, now = Date.now()) {
  if (a.status !== 'trialing') return null;
  return Math.max(0, Math.ceil((new Date(a.trial_ends_at).getTime() - now) / DAY));
}

/** Billing summary for one practice (no PHI). */
export async function accountView(q, practiceId) {
  const a = await ensureAccount(q, practiceId);
  const pricing = await getPricing(q);
  const activePatients = await countActivePatients(q, practiceId, a.current_period_start, a.current_period_end);
  const trialing = a.status === 'trialing';
  return {
    status: a.status,
    trialStartedAt: a.trial_started_at,
    trialEndsAt: a.trial_ends_at,
    trialDaysRemaining: trialDaysRemaining(a),
    trialExtendedDays: a.trial_extended_days,
    periodStart: a.current_period_start,
    periodEnd: a.current_period_end,
    activePatients,
    estimatedChargeCents: trialing ? 0 : pricing.baseFeeCents + pricing.perActivePatientCents * activePatients,
    nextChargeAt: trialing ? null : a.current_period_end,
    paymentMethodReady: a.payment_method_ready,
    paymentMethodLabel: a.payment_method_label,
    subscribedAt: a.subscribed_at,
    provider: getPaymentProvider().name,
    pricing,
  };
}

/** Short status for the staff banner. */
export async function bannerInfo(q, practiceId) {
  const a = await ensureAccount(q, practiceId);
  return { status: a.status, trialDaysRemaining: trialDaysRemaining(a), trialEndsAt: a.trial_ends_at, paymentMethodReady: a.payment_method_ready };
}

async function reconcileStatus(q, practiceId) {
  const a = await q.one(`select * from core.billing_accounts where practice_id = $1`, [practiceId]);
  if (!a || a.status === 'trialing' || a.status === 'canceled') return a?.status;
  const failed = await q.one(`select count(*)::int as n from core.billing_invoices where practice_id = $1 and status = 'failed'`, [practiceId]);
  const status = failed.n > 0 || !a.payment_method_ready ? 'past_due' : 'active';
  if (status !== a.status) {
    await q(`update core.billing_accounts set status = $2, updated_at = now() where practice_id = $1`, [practiceId, status]);
    await audit(q, { practiceId, actorType: 'system', action: 'billing.status_changed', resourceType: 'billing_account', resourceId: practiceId,
      metadata: { from: a.status, to: status } });
    await notify(q, practiceId, { type: 'billing_updated', audience: 'admin' });
  }
  return status;
}

/** Close every billing period that has ended: convert trials, create invoices. */
export async function closeDuePeriods(now = new Date()) {
  return sys(async (q) => {
    const due = await q(`select * from core.billing_accounts where current_period_end <= $1 and status <> 'canceled' for update`, [now]);
    const pricing = await getPricing(q);
    let invoices = 0;
    for (let a of due) {
      for (let guard = 0; guard < 24 && new Date(a.current_period_end) <= now; guard++) {
        const start = new Date(a.current_period_end);
        const nextEnd = addMonth(start);
        if (a.status === 'trialing') {
          const to = a.payment_method_ready ? 'active' : 'past_due';
          a = await q.one(`update core.billing_accounts set status = $2, subscribed_at = coalesce(subscribed_at, $3),
                             current_period_start = $3, current_period_end = $4, updated_at = now() where practice_id = $1 returning *`,
          [a.practice_id, to, start, nextEnd]);
          await audit(q, { practiceId: a.practice_id, actorType: 'system', action: 'billing.trial_ended', resourceType: 'billing_account',
            resourceId: a.practice_id, metadata: { converted_to: to } });
          await notify(q, a.practice_id, { type: 'billing_updated', audience: 'admin' });
          continue;
        }
        const active = await countActivePatients(q, a.practice_id, a.current_period_start, a.current_period_end);
        const amount = pricing.baseFeeCents + pricing.perActivePatientCents * active;
        await q(`insert into core.billing_invoices (practice_id, period_start, period_end, active_patients, base_fee_cents, per_patient_cents, amount_cents, status)
                 values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (practice_id, period_start) do nothing`,
        [a.practice_id, a.current_period_start, a.current_period_end, active, pricing.baseFeeCents, pricing.perActivePatientCents, amount,
          amount > 0 ? 'pending' : 'no_charge']);
        invoices++;
        a = await q.one(`update core.billing_accounts set current_period_start = $2, current_period_end = $3, updated_at = now()
                         where practice_id = $1 returning *`, [a.practice_id, start, nextEnd]);
        await audit(q, { practiceId: a.practice_id, actorType: 'system', action: 'billing.period_closed', resourceType: 'billing_account',
          resourceId: a.practice_id, metadata: { active_patients: active, amount_cents: amount } });
      }
    }
    return { accounts: due.length, invoices };
  });
}

/** Charge pending invoices. Provider calls happen outside database transactions. */
export async function chargePending({ invoiceId = null } = {}) {
  const pending = await sys((q) => q(`select i.*, a.customer_id, a.payment_method_ready, p.name as practice_name
                                      from core.billing_invoices i join core.billing_accounts a on a.practice_id = i.practice_id
                                      join core.practices p on p.id = i.practice_id
                                      where i.status = 'pending' and i.attempts < $1 and ($2::uuid is null or i.id = $2)
                                      order by i.created_at limit 50`, [MAX_ATTEMPTS, invoiceId]));
  const provider = getPaymentProvider();
  const results = [];
  for (const inv of pending) {
    let outcome;
    if (!inv.payment_method_ready || !inv.customer_id) {
      outcome = { status: 'failed', error: 'No payment method on file.' };
    } else {
      try {
        const period = `${new Date(inv.period_start).toISOString().slice(0, 10)} to ${new Date(inv.period_end).toISOString().slice(0, 10)}`;
        outcome = await provider.charge({
          customerId: inv.customer_id, amountCents: inv.amount_cents, idempotencyKey: `pca-${inv.id}-${inv.attempts}`,
          description: `Intake subscription ${period}: ${inv.active_patients} active patient(s)`,
          metadata: { invoice_id: inv.id, practice_id: inv.practice_id },
        });
      } catch (e) {
        outcome = { status: 'error', error: e instanceof PaymentUnavailableError ? e.message : String(e.message || e).slice(0, 200) };
        log.error('billing_charge_failed', { invoice_id: inv.id, message: outcome.error });
      }
    }
    await sys(async (q) => {
      const status = outcome.status === 'paid' ? 'paid' : outcome.status === 'failed' ? 'failed' : 'pending';
      await q(`update core.billing_invoices set status = $2, provider_invoice_id = coalesce($3, provider_invoice_id), failure_reason = $4,
                 attempts = attempts + 1, paid_at = case when $2 = 'paid' then now() else paid_at end where id = $1`,
      [inv.id, status, outcome.id || null, outcome.error || null]);
      await audit(q, { practiceId: inv.practice_id, actorType: 'system', action: `billing.invoice_${status === 'pending' ? 'retry_scheduled' : status}`,
        resourceType: 'billing_invoice', resourceId: inv.id, metadata: { amount_cents: inv.amount_cents, error: outcome.error || null } });
      await reconcileStatus(q, inv.practice_id);
    });
    results.push({ id: inv.id, status: outcome.status });
  }
  return results;
}

/** Job entry point. */
export async function runBilling() {
  const closed = await closeDuePeriods();
  const charged = await chargePending();
  return { ...closed, charged: charged.length };
}

/** Practice admin: start adding/updating a card on the provider's hosted page. */
export async function startCheckout(practiceId) {
  const provider = getPaymentProvider();
  const acct = await tenant(practiceId, async (q) => {
    const a = await ensureAccount(q, practiceId);
    const p = await q.one(`select name from core.practices where id = $1`, [practiceId]);
    return { ...a, practice_name: p?.name };
  });
  const customerId = await provider.ensureCustomer({ customerId: acct.customer_id, practiceId, name: acct.practice_name });
  if (customerId !== acct.customer_id) {
    await tenant(practiceId, (q) => q(`update core.billing_accounts set customer_id = $2, provider = $3, updated_at = now() where practice_id = $1`,
      [practiceId, customerId, provider.name]));
  }
  return provider.createSetupSession({
    customerId, practiceId,
    successUrl: `${config.baseUrl}/staff/?billing_session={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${config.baseUrl}/staff/?billing_cancelled=1`,
  });
}

/** Apply a completed checkout (from the return redirect or the provider webhook). Idempotent. */
export async function confirmCheckout(practiceId, sessionId, actor = null) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_]{6,255}$/.test(sessionId)) throw badRequest('validation_error', 'Invalid checkout session.');
  const provider = getPaymentProvider();
  const s = await provider.getSetupSession(sessionId);
  if (!s || s.practiceId !== practiceId) throw notFound('Checkout session not found.');
  if (!s.complete || !s.paymentMethodId) return { ok: false, message: 'The payment method was not added.' };
  await provider.setDefaultPaymentMethod(s.customerId, s.paymentMethodId);
  const hadFailed = await tenant(practiceId, async (q) => {
    await ensureAccount(q, practiceId);
    await q(`update core.billing_accounts set payment_method_ready = true, payment_method_label = $2, customer_id = $3, updated_at = now()
             where practice_id = $1`, [practiceId, s.label, s.customerId]);
    await audit(q, { practiceId, actorType: actor ? 'staff' : 'system', actorId: actor?.userId || null, action: 'billing.payment_method_added',
      resourceType: 'billing_account', resourceId: practiceId, metadata: { label: s.label } });
    const failed = await q(`update core.billing_invoices set status = 'pending', attempts = 0 where practice_id = $1 and status = 'failed' returning id`, [practiceId]);
    await reconcileStatus(q, practiceId);
    return failed.length > 0;
  });
  if (hadFailed) await chargePending();
  return { ok: true };
}

/** Practice admin: retry a failed invoice. */
export async function retryInvoice(practiceId, invoiceId, actor) {
  await tenant(practiceId, async (q) => {
    const inv = await q.one(`select * from core.billing_invoices where id = $1 and practice_id = $2`, [invoiceId, practiceId]);
    if (!inv) throw notFound();
    if (inv.status !== 'failed') throw conflict('not_failed', 'Only a failed payment can be retried.');
    await q(`update core.billing_invoices set status = 'pending', attempts = 0 where id = $1`, [invoiceId]);
    await audit(q, { practiceId, actorType: 'staff', actorId: actor.userId, action: 'billing.invoice_retry', resourceType: 'billing_invoice', resourceId: invoiceId });
  });
  const [r] = await chargePending({ invoiceId });
  return r || { id: invoiceId, status: 'pending' };
}

/** Platform admin: extend a practice's free trial (only before any paid period). */
export async function extendTrial(practiceId, days, actor) {
  const n = Number.parseInt(days, 10);
  if (!(n >= 1 && n <= 180)) throw badRequest('validation_error', 'Extension must be 1-180 days.');
  return sys(async (q) => {
    if (!(await q.one(`select 1 from core.practices where id = $1`, [practiceId]))) throw notFound();
    const a = await ensureAccount(q, practiceId);
    const paid = await q.one(`select count(*)::int as n from core.billing_invoices where practice_id = $1 and status = 'paid'`, [practiceId]);
    if (a.status === 'canceled' || paid.n > 0 || (a.status === 'active' && a.subscribed_at)) {
      throw conflict('trial_not_extendable', 'This practice is already on a paid subscription; the trial cannot be extended.');
    }
    const base = Math.max(new Date(a.trial_ends_at).getTime(), Date.now());
    const end = new Date(base + n * DAY);
    await q(`update core.billing_invoices set status = 'void' where practice_id = $1 and status in ('pending','failed')`, [practiceId]);
    await q(`update core.billing_accounts set status = 'trialing', trial_ends_at = $2, trial_extended_days = trial_extended_days + $3,
               current_period_start = trial_started_at, current_period_end = $2, subscribed_at = null, updated_at = now()
             where practice_id = $1`, [practiceId, end, n]);
    await audit(q, { ...actor, practiceId, action: 'billing.trial_extended', resourceType: 'billing_account', resourceId: practiceId,
      metadata: { days: n, from: a.trial_ends_at, to: end.toISOString() } });
    await notify(q, practiceId, { type: 'billing_updated', audience: 'all' });
    return accountView(q, practiceId);
  });
}

/** Platform admin: billing overview for all practices. */
export async function platformOverview() {
  return sys(async (q) => {
    const practices = await q(`select id, name, status from core.practices order by name`);
    const rows = [];
    for (const p of practices) rows.push({ practiceId: p.id, name: p.name, practiceStatus: p.status, ...(await accountView(q, p.id)) });
    const pricing = await getPricing(q);
    return { pricing, provider: getPaymentProvider().name, practices: rows };
  });
}

export async function invoicesFor(q, practiceId) {
  return q(`select id, period_start, period_end, active_patients, base_fee_cents, per_patient_cents, amount_cents, status, failure_reason, created_at, paid_at
            from core.billing_invoices where practice_id = $1 order by period_start desc limit 24`, [practiceId]);
}

/** Stripe webhook events. */
export async function handleProviderEvent(event) {
  const obj = event?.data?.object || {};
  if (event.type === 'checkout.session.completed' && obj.mode === 'setup' && obj.metadata?.practice_id) {
    await confirmCheckout(obj.metadata.practice_id, obj.id);
  } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    await sys(async (q) => {
      const inv = await q.one(`select id, practice_id, status from core.billing_invoices where provider_invoice_id = $1`, [obj.id]);
      if (!inv) return;
      const status = event.type === 'invoice.paid' ? 'paid' : 'failed';
      if (inv.status === status || inv.status === 'void') return;
      await q(`update core.billing_invoices set status = $2, paid_at = case when $2 = 'paid' then now() else paid_at end,
                 failure_reason = case when $2 = 'failed' then 'Payment failed at the payment provider.' else null end where id = $1`, [inv.id, status]);
      await audit(q, { practiceId: inv.practice_id, actorType: 'system', action: `billing.invoice_${status}`, resourceType: 'billing_invoice',
        resourceId: inv.id, metadata: { source: 'webhook' } });
      await reconcileStatus(q, inv.practice_id);
    });
  }
}



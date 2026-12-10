// Payment provider adapters for practice subscriptions.
//
// Card details never touch this server: practices add a card on the provider's
// hosted page (Stripe Checkout in "setup" mode) and we only keep the customer id
// and a display label such as "Visa •••• 4242".
//
//  - StripeProvider: Stripe REST API (form-encoded) with idempotency keys and
//    webhook signature verification. Needs STRIPE_SECRET_KEY (+ STRIPE_WEBHOOK_SECRET).
//  - DevPaymentProvider: offline simulator for development and tests. Its
//    "checkout" page lets you simulate a working card or a card that is declined.
import crypto from 'node:crypto';
import { config } from '../config.js';

export class PaymentUnavailableError extends Error {}

function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? form(x, `${key}[${i}]`, out) : out.append(`${key}[]`, String(x))));
    else if (typeof v === 'object') form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

class StripeProvider {
  name = 'stripe';

  async request(method, path, params, idempotencyKey) {
    if (!config.billing.stripeSecretKey) throw new PaymentUnavailableError('Stripe is not configured');
    const headers = { Authorization: `Bearer ${config.billing.stripeSecretKey}` };
    let url = `https://api.stripe.com/v1${path}`;
    let body;
    if (method === 'GET') { if (params) url += `?${form(params)}`; } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = form(params || {}).toString();
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    }
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw new PaymentUnavailableError(`Stripe unreachable: ${String(e.message).slice(0, 120)}`);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json?.error?.message || `Stripe error ${res.status}`);
      err.status = res.status; err.code = json?.error?.code || json?.error?.type; err.declined = res.status === 402;
      throw err;
    }
    return json;
  }

  async ensureCustomer({ customerId, practiceId, name }) {
    if (customerId) return customerId;
    const c = await this.request('POST', '/customers', { name, metadata: { practice_id: practiceId } }, `cust-${practiceId}`);
    return c.id;
  }

  async createSetupSession({ customerId, practiceId, successUrl, cancelUrl }) {
    const s = await this.request('POST', '/checkout/sessions', {
      mode: 'setup', customer: customerId, payment_method_types: ['card'], currency: config.billing.currency,
      success_url: successUrl, cancel_url: cancelUrl,
      metadata: { practice_id: practiceId }, setup_intent_data: { metadata: { practice_id: practiceId } },
    });
    return { id: s.id, url: s.url };
  }

  async getSetupSession(id) {
    const s = await this.request('GET', `/checkout/sessions/${encodeURIComponent(id)}`, { expand: ['setup_intent.payment_method'] });
    const pm = s.setup_intent?.payment_method;
    const card = pm?.card;
    return {
      id: s.id, complete: s.status === 'complete', practiceId: s.metadata?.practice_id || null, customerId: s.customer,
      paymentMethodId: pm?.id || null,
      label: card ? `${card.brand[0].toUpperCase()}${card.brand.slice(1)} •••• ${card.last4}` : (pm ? 'Payment method on file' : null),
    };
  }

  async setDefaultPaymentMethod(customerId, paymentMethodId) {
    await this.request('POST', `/customers/${customerId}`, { invoice_settings: { default_payment_method: paymentMethodId } });
  }

  /** Create, finalize and pay a one-line invoice. Returns { id, status: 'paid'|'failed'|'pending', error }. */
  async charge({ customerId, amountCents, description, idempotencyKey, metadata }) {
    const inv = await this.request('POST', '/invoices', {
      customer: customerId, collection_method: 'charge_automatically', auto_advance: false,
      pending_invoice_items_behavior: 'exclude', currency: config.billing.currency, description, metadata,
    }, `${idempotencyKey}-invoice`);
    await this.request('POST', '/invoiceitems', { customer: customerId, invoice: inv.id, amount: amountCents,
      currency: config.billing.currency, description }, `${idempotencyKey}-item`);
    await this.request('POST', `/invoices/${inv.id}/finalize`, {}, `${idempotencyKey}-finalize`);
    try {
      const paid = await this.request('POST', `/invoices/${inv.id}/pay`, {}, `${idempotencyKey}-pay`);
      return { id: inv.id, status: paid.status === 'paid' ? 'paid' : 'pending' };
    } catch (e) {
      if (e.declined || e.status === 402) return { id: inv.id, status: 'failed', error: e.message };
      throw e;
    }
  }

  /** Verify the Stripe-Signature header (HMAC-SHA256 of "t.payload", 5-minute tolerance). */
  verifyWebhook(rawBody, header) {
    const secret = config.billing.stripeWebhookSecret;
    if (!secret || !header) return null;
    const items = String(header).split(',').map((p) => p.trim().split('='));
    const t = items.find(([k]) => k === 't')?.[1];
    const sigs = items.filter(([k]) => k === 'v1').map(([, v]) => v);
    if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return null;
    const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    const ok = sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
    if (!ok) return null;
    try { return JSON.parse(rawBody); } catch { return null; }
  }
}

class DevPaymentProvider {
  name = 'dev';
  sessions = new Map();
  customers = new Map(); // customerId -> { declines }

  async ensureCustomer({ customerId }) {
    if (customerId) return customerId;
    const id = `dev_cus_${crypto.randomUUID().slice(0, 12)}`;
    this.customers.set(id, { declines: false });
    return id;
  }

  async createSetupSession({ customerId, practiceId, successUrl, cancelUrl }) {
    const id = `dev_cs_${crypto.randomUUID().replace(/-/g, '')}`;
    this.sessions.set(id, { id, customerId, practiceId, successUrl, cancelUrl, complete: false, label: null, declines: false });
    return { id, url: `${config.baseUrl}/dev/billing-checkout/${id}` };
  }

  /** Called by the dev checkout page. outcome: 'card' | 'declining_card' | 'cancel'. Returns redirect URL. */
  completeDevSession(id, outcome) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (outcome === 'cancel') return s.cancelUrl;
    s.complete = true;
    s.declines = outcome === 'declining_card';
    s.label = s.declines ? 'Test card that declines (dev)' : 'Test card •••• 4242 (dev)';
    s.paymentMethodId = `dev_pm_${crypto.randomUUID().slice(0, 12)}`;
    return s.successUrl.replace('{CHECKOUT_SESSION_ID}', id);
  }

  async getSetupSession(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    return { id, complete: s.complete, practiceId: s.practiceId, customerId: s.customerId, paymentMethodId: s.paymentMethodId || null, label: s.label };
  }

  async setDefaultPaymentMethod(customerId, paymentMethodId) {
    const s = [...this.sessions.values()].find((x) => x.paymentMethodId === paymentMethodId);
    this.customers.set(customerId, { declines: !!s?.declines });
  }

  async charge({ customerId, idempotencyKey }) {
    const id = `dev_in_${idempotencyKey.slice(0, 18)}`;
    if (this.customers.get(customerId)?.declines) return { id, status: 'failed', error: 'Your card was declined. (simulated)' };
    return { id, status: 'paid' };
  }

  verifyWebhook() { return null; }
}

class NoPaymentProvider {
  name = 'none';
  async ensureCustomer() { throw new PaymentUnavailableError('Billing is not configured. Set STRIPE_SECRET_KEY.'); }
  async createSetupSession() { throw new PaymentUnavailableError('Billing is not configured.'); }
  async getSetupSession() { return null; }
  async setDefaultPaymentMethod() { throw new PaymentUnavailableError('Billing is not configured.'); }
  async charge() { throw new PaymentUnavailableError('Billing is not configured.'); }
  verifyWebhook() { return null; }
}

let provider = null;
export function getPaymentProvider() {
  if (!provider) {
    const p = config.billing.provider;
    provider = p === 'stripe' ? new StripeProvider() : p === 'dev' && !config.isProd ? new DevPaymentProvider() : new NoPaymentProvider();
  }
  return provider;
}
/** Test hook. */
export function setPaymentProvider(p) { provider = p; }
export { DevPaymentProvider, StripeProvider };

// Payment-provider webhook and the development checkout simulator.
import express from 'express';
import { config } from '../config.js';
import { forbidden, notFound, log } from '../lib/http.js';
import { getPaymentProvider } from '../services/payments.js';
import { handleProviderEvent } from '../services/billing.js';

/** POST /webhooks/billing/stripe — signature-verified Stripe events. */
export const billingWebhookRouter = express.Router();
billingWebhookRouter.post('/stripe', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  const provider = getPaymentProvider();
  if (provider.name !== 'stripe') throw forbidden();
  const event = provider.verifyWebhook(req.body?.toString('utf8') || '', req.get('stripe-signature'));
  if (!event) throw forbidden();
  try {
    await handleProviderEvent(event);
  } catch (e) {
    log.error('billing_webhook_failed', { type: event.type, message: String(e.message).slice(0, 200) });
    return res.status(500).json({ received: false }); // provider retries
  }
  res.json({ received: true });
});

/** Development only: stands in for the provider's hosted card page. No card data is entered. */
export const devCheckoutRouter = express.Router();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

devCheckoutRouter.get('/:id', (req, res) => {
  const p = getPaymentProvider();
  if (config.isProd || p.name !== 'dev' || !p.sessions.has(req.params.id)) throw notFound();
  const id = esc(req.params.id);
  res.set('Cache-Control', 'no-store').type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Test checkout (development)</title><link rel="stylesheet" href="/css/app.css"></head>
<body><main class="login card stack">
<h1>Test checkout</h1>
<p class="notice warn">Development simulator. No real card is used and no money moves. With Stripe configured, practices see Stripe's secure card page here instead.</p>
<form method="post" action="/dev/billing-checkout/${id}" class="stack">
<button type="submit" name="outcome" value="card">Add a working test card</button>
<button type="submit" name="outcome" value="declining_card" class="secondary">Add a test card that will be declined</button>
<button type="submit" name="outcome" value="cancel" class="link">Cancel</button>
</form></main></body></html>`);
});

devCheckoutRouter.post('/:id', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
  const p = getPaymentProvider();
  if (config.isProd || p.name !== 'dev') throw notFound();
  const outcome = ['card', 'declining_card', 'cancel'].includes(req.body?.outcome) ? req.body.outcome : 'cancel';
  const url = p.completeDevSession(req.params.id, outcome);
  if (!url) throw notFound();
  res.redirect(303, url);
});

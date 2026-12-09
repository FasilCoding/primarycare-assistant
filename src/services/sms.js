// SMS provider abstraction (§6.5, §14.7). The message never contains PHI.
//  - console: development provider; writes to an in-memory outbox (visible at
//    /dev/outbox outside production) and simulates delivery receipts.
//  - twilio: Twilio Programmable Messaging REST API (HIPAA-eligible with a BAA).
import crypto from 'node:crypto';
import { config } from '../config.js';
import { log } from '../lib/http.js';

export const INVITE_TEMPLATE = (url) =>
  `Your medical office has invited you to complete a brief intake questionnaire. Open your secure link: ${url}. Do not reply with medical information. If this is an emergency, call 911.`;

export function segmentsFor(text) {
  // GSM-7 single segment = 160 chars, concatenated = 153 chars each.
  return text.length <= 160 ? 1 : Math.ceil(text.length / 153);
}

export const devOutbox = [];

class ConsoleProvider {
  name = 'console';
  constructor() { this.onStatus = null; }
  async send(to, body) {
    const id = `dev_${crypto.randomUUID()}`;
    devOutbox.unshift({ id, to, body, at: new Date().toISOString() });
    if (devOutbox.length > 50) devOutbox.pop();
    if (!config.isTest) console.log(`\n[dev-sms] to ${to}:\n  ${body}\n`);
    // Simulated provider callbacks: sent -> delivered.
    const fail = to.endsWith('0000'); // test hook: numbers ending 0000 fail delivery
    setTimeout(() => this.onStatus?.(id, 'sent'), config.isTest ? 5 : 300).unref?.();
    setTimeout(() => this.onStatus?.(id, fail ? 'undelivered' : 'delivered', fail ? '30003' : null), config.isTest ? 10 : 1200).unref?.();
    return { providerMessageId: id, status: 'queued' };
  }
}

class TwilioProvider {
  name = 'twilio';
  async send(to, body) {
    const { twilioAccountSid: sid, twilioAuthToken: tok, twilioFrom: from } = config.sms;
    if (!sid || !tok || !from) throw new Error('Twilio is not configured');
    const params = new URLSearchParams({ To: to, From: from, Body: body,
      StatusCallback: `${config.baseUrl}/webhooks/sms/status` });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${tok}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json.message || `Twilio error ${res.status}`);
      err.code = String(json.code || res.status);
      throw err;
    }
    return { providerMessageId: json.sid, status: json.status === 'queued' ? 'queued' : 'sent' };
  }
}

/** Validate Twilio's X-Twilio-Signature header. */
export function verifyTwilioSignature(url, params, signature) {
  const tok = config.sms.twilioAuthToken;
  if (!tok || !signature) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  const expected = crypto.createHmac('sha1', tok).update(data).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

let provider = null;
export function getSmsProvider() {
  if (!provider) {
    provider = config.sms.provider === 'twilio' ? new TwilioProvider() : new ConsoleProvider();
    log.info('sms_provider', { provider: provider.name });
  }
  return provider;
}
export function setSmsProvider(p) { provider = p; }

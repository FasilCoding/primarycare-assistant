// SMS provider webhooks: delivery status and inbound STOP/HELP (§6.5, §14.7).
import express from 'express';
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { hmac } from '../lib/crypto.js';
import { normalizeUsPhone } from '../lib/phone.js';
import { audit } from '../lib/audit.js';
import { forbidden } from '../lib/http.js';
import { verifyTwilioSignature, getSmsProvider } from '../services/sms.js';
import { handleSmsStatus } from '../services/jobs.js';
import { notify } from '../services/notifications.js';

const router = express.Router();
router.use(express.urlencoded({ extended: false, limit: '20kb' }));

function checkSignature(req) {
  if (config.sms.provider !== 'twilio') {
    if (config.isProd) throw forbidden();
    return; // dev/test: console provider has no signature
  }
  const url = `${config.baseUrl}${req.originalUrl}`;
  if (!verifyTwilioSignature(url, req.body || {}, req.get('x-twilio-signature'))) throw forbidden();
}

router.post('/sms/status', async (req, res) => {
  checkSignature(req);
  await handleSmsStatus(req.body.MessageSid, req.body.MessageStatus, req.body.ErrorCode || null);
  res.type('text/xml').send('<Response/>');
});

const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit)\s*$/i;
const HELP = /^\s*(help|info)\s*$/i;
const START = /^\s*(start|unstop|yes)\s*$/i;

router.post('/sms/inbound', async (req, res) => {
  checkSignature(req);
  const from = normalizeUsPhone(String(req.body.From || ''));
  const body = String(req.body.Body || '');
  if (!from) return res.type('text/xml').send('<Response/>');
  const phoneHash = hmac(from, 'phone');
  if (STOP.test(body)) {
    await sys(async (q) => {
      await q(`insert into core.sms_opt_outs (phone_hash, source) values ($1, 'STOP') on conflict (phone_hash) do update set opted_out_at = now()`, [phoneHash]);
      await audit(q, { actorType: 'patient', action: 'sms.opt_out', metadata: { keyword: 'STOP' } });
    });
    // Notify staff at practices with an active session for this number (§6.5).
    const active = await sys((q) => q(`select distinct s.practice_id, s.id from clinical.intake_sessions s
                                       join identity.session_identity_links l on l.session_id = s.id
                                       join identity.patients p on p.id = l.patient_id
                                       where p.phone_hash = $1 and s.status in ('created','link_sent','started','in_progress')`, [phoneHash]));
    for (const a of active) await tenant(a.practice_id, (q) => notify(q, a.practice_id, { type: 'sms_opt_out', audience: 'all', sessionId: a.id }));
    return res.type('text/xml').send('<Response><Message>You have been unsubscribed and will not receive more intake messages. Reply START to resubscribe.</Message></Response>');
  }
  if (START.test(body)) {
    await sys(async (q) => {
      await q(`delete from core.sms_opt_outs where phone_hash = $1`, [phoneHash]);
      await audit(q, { actorType: 'patient', action: 'sms.opt_in', metadata: { keyword: 'START' } });
    });
    return res.type('text/xml').send('<Response><Message>You are resubscribed to intake messages.</Message></Response>');
  }
  if (HELP.test(body)) {
    return res.type('text/xml').send(`<Response><Message>${config.sms.supportText.replace(/[<&>]/g, '')}</Message></Response>`);
  }
  // Any other reply: do not process medical information sent by SMS.
  res.type('text/xml').send('<Response><Message>This number does not accept replies. Please speak with the front desk. If this is an emergency, call 911.</Message></Response>');
});

export { getSmsProvider };
export default router;

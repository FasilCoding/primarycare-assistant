// Patient API (token-scoped; no access to staff or admin functions, §3.3).
import express from 'express';
import { config } from '../config.js';
import { enforce } from '../lib/rateLimit.js';
import { unauthorized, clientIp } from '../lib/http.js';
import { cookieOpts } from '../auth/index.js';
import { hmac } from '../lib/crypto.js';
import * as intake from '../services/intake.js';

export const PATIENT_COOKIE = 'pca_patient';
const router = express.Router();

// Per-IP and per-token rate limits (§6.2, §18.1).
function limits(req, name, perIp, perToken) {
  enforce(`p:${name}:ip:${clientIp(req)}`, perIp, 15 * 60_000);
  if (req.body?.token) enforce(`p:${name}:tok:${hmac(String(req.body.token), 'rl')}`, perToken, 15 * 60_000);
}

const meta = (req) => ({ ip: clientIp(req), userAgent: req.get('user-agent') });

router.post('/open', async (req, res) => {
  limits(req, 'open', 120, 60);
  res.json(await intake.openLink(req.body?.token, req.cookies?.[PATIENT_COOKIE]));
});

router.post('/acknowledge', async (req, res) => {
  limits(req, 'ack', 60, 20);
  res.json(await intake.acknowledge(req.body?.token, req.body || {}, meta(req)));
});

router.post('/verify', async (req, res) => {
  limits(req, 'verify', 30, 15);
  const out = await intake.verifyIdentity(req.body?.token, req.body || {}, meta(req));
  if (out.ok) {
    const maxAge = Math.max(60_000, new Date(out.expiresAt).getTime() - Date.now() + 30 * 60_000);
    res.cookie(PATIENT_COOKIE, out.deviceSecret, cookieOpts(maxAge));
    return res.json({ ok: true });
  }
  res.status(out.locked ? 423 : 401).json({ ok: false, locked: out.locked, remaining: out.remaining,
    message: out.locked ? 'Too many attempts. Please contact the front desk.' : "That didn't match our records. Please try again." });
});

async function requirePatient(req) {
  const pc = await intake.patientContext(req.cookies?.[PATIENT_COOKIE]);
  if (!pc) throw unauthorized('Your session has ended. Please contact the front desk.');
  return pc;
}

router.get('/state', async (req, res) => {
  enforce(`p:state:ip:${clientIp(req)}`, 600, 15 * 60_000);
  res.json(await intake.getState(await requirePatient(req)));
});

router.post('/answer', async (req, res) => {
  enforce(`p:answer:ip:${clientIp(req)}`, 120, 15 * 60_000);
  const pc = await requirePatient(req);
  res.json(await intake.submitAnswer(pc, req.body || {}, meta(req)));
});

router.post('/end', async (req, res) => {
  const pc = await requirePatient(req);
  res.json(await intake.endByPatient(pc, meta(req)));
});

router.get('/config', (_req, res) => {
  res.json({ maxQuestions: config.session.maxQuestions });
});

export default router;

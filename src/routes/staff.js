// Staff authentication, invitations, front-desk session operations, SSE and
// notifications. Front desk sees operational data only (§5.2, §5.3).
import express from 'express';
import QRCode from 'qrcode';
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { audit, actorFrom } from '../lib/audit.js';
import { limiter } from '../lib/rateLimit.js';
import { cleanName, fullNameProblem } from '../lib/names.js';
import { badRequest, unauthorized, notFound, clientIp, uuidParam, str, HttpError, conflict } from '../lib/http.js';
import { hmac, hashPassword, passwordPolicyError, newTotpSecret, encrypt, decrypt, otpauthUrl } from '../lib/crypto.js';
import { maskPhone } from '../lib/phone.js';
import {
  STAFF_COOKIE, cookieOpts, staffLogin, staffMfa, preMfaStaffSession, requireStaff, requireRole, revokeSession,
} from '../auth/index.js';
import * as sessions from '../services/sessions.js';
import { subscribe } from '../services/notifications.js';
import { bannerInfo } from '../services/billing.js';

export const authRouter = express.Router();
export const staffRouter = express.Router();

const meta = (req) => ({ ip: clientIp(req), userAgent: req.get('user-agent') });

// ───────────── Auth ─────────────
authRouter.post('/login', limiter('staff-login', 20, 15 * 60_000), async (req, res) => {
  const r = await staffLogin(req.body?.email, req.body?.password, meta(req));
  if (!r.ok) return res.status(401).json({ error: r.locked ? 'locked' : 'invalid_credentials',
    message: r.locked ? 'Account temporarily locked. Try again in 15 minutes.' : 'Email or password is incorrect.' });
  res.cookie(STAFF_COOKIE, r.secret, cookieOpts(r.expires.getTime() - Date.now()));
  res.json({ mfaRequired: true, mfaEnrolled: r.mfaEnrolled });
});

authRouter.get('/mfa/setup', async (req, res) => {
  const s = await preMfaStaffSession(req.cookies?.[STAFF_COOKIE]);
  if (!s) throw unauthorized();
  const out = await sys(async (q) => {
    const u = await q.one(`select id, email, mfa_enabled, mfa_secret_enc from core.staff_users where id = $1`, [s.user_id]);
    if (u.mfa_enabled) return { enrolled: true };
    let secret = u.mfa_secret_enc ? decrypt(u.mfa_secret_enc) : null;
    if (!secret) {
      secret = newTotpSecret();
      await q(`update core.staff_users set mfa_secret_enc = $2 where id = $1`, [u.id, encrypt(secret)]);
    }
    return { enrolled: false, secret, url: otpauthUrl(secret, u.email) };
  });
  if (out.enrolled) return res.json({ enrolled: true });
  res.json({ enrolled: false, secret: out.secret, otpauth: out.url,
    qrSvg: await QRCode.toString(out.url, { type: 'svg', margin: 1 }) });
});

authRouter.post('/mfa', limiter('staff-mfa', 20, 15 * 60_000), async (req, res) => {
  const r = await staffMfa(req.cookies?.[STAFF_COOKIE], String(req.body?.code || ''), meta(req));
  if (!r.ok) {
    if (r.locked) return res.status(423).json({ error: 'locked', message: 'Too many failed attempts. This account is locked for 15 minutes.' });
    return res.status(401).json({ error: 'invalid_code', remaining: r.remaining,
      message: `That code is not valid. Use the current code for this account.${r.remaining != null ? ` ${r.remaining} attempt(s) left before a 15-minute lock.` : ''}` });
  }
  res.json({ ok: true });
});

authRouter.get('/me', requireStaff({ practiceOptional: true }), async (req, res) => {
  const s = req.staff;
  const billingInfo = s.practiceId ? await tenant(s.practiceId, (q) => bannerInfo(q, s.practiceId)) : null;
  const practices = [...new Map(s.memberships.filter((m) => m.status === 'active')
    .map((m) => [m.practice_id, { id: m.practice_id, name: m.practice_name }])).values()];
  res.json({ user: { id: s.userId, name: s.name, email: s.email }, csrf: s.csrf, activePracticeId: s.practiceId,
    roles: s.roles, practices, idleMinutes: config.session.staffIdleMinutes, billing: billingInfo });
});

authRouter.post('/practice', requireStaff({ practiceOptional: true }), async (req, res) => {
  const pid = uuidParam(req.body?.practiceId);
  const ok = req.staff.memberships.some((m) => m.practice_id === pid && m.status === 'active');
  if (!ok) throw new HttpError(403, 'forbidden', 'You are not a member of that practice.');
  await sys(async (q) => {
    await q(`update core.staff_sessions set active_practice_id = $2 where id = $1`, [req.staff.sessionId, pid]);
    await audit(q, { ...actorFrom(req), practiceId: pid, action: 'auth.practice_selected' });
  });
  res.json({ ok: true });
});

authRouter.post('/logout', async (req, res) => {
  await revokeSession('staff', req.cookies?.[STAFF_COOKIE]);
  res.clearCookie(STAFF_COOKIE, { path: '/' });
  res.json({ ok: true });
});

authRouter.get('/invitations/:token', async (req, res) => {
  const inv = await sys((q) => q.one(`select i.email, i.roles, i.expires_at, i.accepted_at, p.name as practice_name
                                      from core.staff_invitations i join core.practices p on p.id = i.practice_id
                                      where i.token_hash = $1`, [hmac(req.params.token, 'invite')]));
  if (!inv || inv.accepted_at || new Date(inv.expires_at) < new Date()) throw notFound('This invitation is invalid or has expired.');
  res.json({ email: inv.email, roles: inv.roles, practiceName: inv.practice_name });
});

authRouter.post('/invitations/accept', limiter('invite-accept', 20, 15 * 60_000), async (req, res) => {
  const token = String(req.body?.token || '');
  const nameErr = fullNameProblem(req.body?.name);
  if (nameErr) throw badRequest('invalid_name', nameErr);
  const name = cleanName(req.body.name);
  const password = String(req.body?.password || '');
  const pwErr = passwordPolicyError(password);
  if (pwErr) throw badRequest('weak_password', pwErr);
  await sys(async (q) => {
    const inv = await q.one(`select * from core.staff_invitations where token_hash = $1 for update`, [hmac(token, 'invite')]);
    if (!inv || inv.accepted_at || new Date(inv.expires_at) < new Date()) throw notFound('This invitation is invalid or has expired.');
    let u = await q.one(`select id, password_hash from core.staff_users where email = $1`, [inv.email]);
    if (!u) {
      u = await q.one(`insert into core.staff_users (name, email, password_hash) values ($1,$2,$3) returning id`,
        [name, inv.email, hashPassword(password)]);
    } else if (!u.password_hash) {
      await q(`update core.staff_users set name = $2, password_hash = $3 where id = $1`, [u.id, name, hashPassword(password)]);
    }
    for (const role of inv.roles) {
      await q(`insert into core.staff_practice_memberships (user_id, practice_id, role) values ($1,$2,$3)
               on conflict (user_id, practice_id, role) do update set active = true`, [u.id, inv.practice_id, role]);
    }
    await q(`update core.staff_invitations set accepted_at = now() where id = $1`, [inv.id]);
    await audit(q, { practiceId: inv.practice_id, actorType: 'staff', actorId: u.id, action: 'staff.invitation_accepted',
      resourceType: 'staff_invitation', resourceId: inv.id, ip: clientIp(req), userAgent: req.get('user-agent'),
      metadata: { roles: inv.roles } });
  });
  res.json({ ok: true });
});

// ───────────── Front desk & shared session operations ─────────────
staffRouter.use(requireStaff());

const ANY_STAFF = ['front_desk', 'nurse', 'physician', 'practice_admin'];
const OPERATORS = ['front_desk', 'nurse', 'physician'];

/** Operational session list — no clinical content (§5.3). */
staffRouter.get('/sessions', requireRole(...ANY_STAFF), async (req, res) => {
  const scope = req.query.scope === 'completed' ? 'completed' : req.query.scope === 'all' ? 'all' : 'active';
  const rows = await tenant(req.staff.practiceId, (q) => q(`
    select s.id, s.status, s.questions_answered, s.created_at, s.link_sent_at, s.started_at, s.expires_at, s.completed_at,
           s.terminated_at, s.last_activity_at, s.resend_count, s.needs_staff_help, s.termination_reason, s.completion_reason,
           p.name as patient_name, p.phone_last4,
           (select m.status from core.sms_messages m where m.session_id = s.id order by m.created_at desc limit 1) as sms_status,
           (select m.error_code from core.sms_messages m where m.session_id = s.id order by m.created_at desc limit 1) as sms_error,
           (select t.locked_at is not null from clinical.session_tokens t where t.session_id = s.id order by t.created_at desc limit 1) as verify_locked,
           exists (select 1 from clinical.safety_alerts a where a.session_id = s.id and a.status <> 'resolved') as alert_open
    from clinical.intake_sessions s
    join identity.session_identity_links l on l.session_id = s.id
    join identity.patients p on p.id = l.patient_id
    where ($1 = 'all' or ($1 = 'active' and s.status in ('created','link_sent','started','in_progress'))
           or ($1 = 'completed' and s.status not in ('created','link_sent','started','in_progress')))
      and s.created_at > now() - interval '7 days'
    order by s.created_at desc limit 200`, [scope]));
  res.json(rows.map((r) => ({
    id: r.id, ref: r.id.slice(0, 8), patientName: r.patient_name, maskedPhone: maskPhone(r.phone_last4), status: r.status,
    questionsAnswered: r.questions_answered, createdAt: r.created_at, linkSentAt: r.link_sent_at, startedAt: r.started_at,
    expiresAt: r.expires_at, endedAt: r.completed_at || r.terminated_at, lastActivityAt: r.last_activity_at,
    resendCount: r.resend_count, smsStatus: r.sms_status, smsError: r.sms_error, verifyLocked: !!r.verify_locked,
    needsHelp: r.needs_staff_help, alertOpen: r.alert_open, terminationReason: r.termination_reason,
    completionReason: r.completion_reason,
  })));
});

staffRouter.post('/sessions', requireRole('front_desk', 'nurse', 'physician'), async (req, res) => {
  const b = req.body || {};
  const out = await sessions.createSession(req.staff, {
    name: b.name, phone: b.phone, smsConsent: b.smsConsent, readBackConfirmed: b.readBackConfirmed, dob: b.dob,
    overrideDuplicate: b.overrideDuplicate,
  });
  res.status(201).json(out);
});

staffRouter.post('/sessions/:id/resend', requireRole(...OPERATORS), async (req, res) => {
  res.json(await sessions.resendInvite(req.staff, uuidParam(req.params.id)));
});

staffRouter.post('/sessions/:id/qr', requireRole(...OPERATORS), async (req, res) => {
  res.json(await sessions.qrFallback(req.staff, uuidParam(req.params.id)));
});

staffRouter.post('/sessions/:id/cancel', requireRole(...OPERATORS), async (req, res) => {
  const r = await sessions.cancelSession(req.staff, uuidParam(req.params.id), 'cancel');
  res.json({ status: r.session.status, idempotent: r.idempotent });
});

staffRouter.post('/sessions/:id/invalidate', requireRole(...OPERATORS), async (req, res) => {
  const r = await sessions.cancelSession(req.staff, uuidParam(req.params.id), 'invalidate');
  res.json({ status: r.session.status, idempotent: r.idempotent });
});

staffRouter.post('/sessions/:id/called-in', requireRole(...OPERATORS), async (req, res) => {
  const r = await sessions.patientCalledIn(req.staff, uuidParam(req.params.id));
  res.json({ status: r.session.status, idempotent: r.idempotent, emergencyPreserved: !!r.emergencyPreserved,
    calledInAt: r.session.patient_called_in_at });
});

staffRouter.get('/practice-settings', async (req, res) => {
  const s = await tenant(req.staff.practiceId, (q) => q.one(`select verification_mode, link_expiry_minutes, front_desk_can_call_in
                                                             from core.practice_settings where practice_id = $1`, [req.staff.practiceId]));
  res.json({ verificationMode: s.verification_mode, linkExpiryMinutes: s.link_expiry_minutes, frontDeskCanCallIn: s.front_desk_can_call_in });
});

staffRouter.get('/notifications', async (req, res) => {
  const clinical = req.staff.roles.some((r) => r === 'nurse' || r === 'physician');
  const admin = req.staff.roles.includes('practice_admin');
  const rows = await tenant(req.staff.practiceId, (q) => q(`
    select id, type, audience, payload, created_at from core.notifications
    where audience = 'all' or ($1 and audience = 'clinical') or ($2 and audience = 'admin') or audience = 'front_desk'
    order by created_at desc limit 50`, [clinical, admin]));
  res.json(rows);
});

/** Server-Sent Events: generic signals only; clients refetch through RBAC-checked APIs. */
staffRouter.get('/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const clinical = req.staff.roles.some((r) => r === 'nurse' || r === 'physician');
  const admin = req.staff.roles.includes('practice_admin');
  const unsub = subscribe(req.staff.practiceId, (ev) => {
    if (ev.audience === 'clinical' && !clinical) return;
    if (ev.audience === 'admin' && !admin) return;
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify({ type: ev.type, session_id: ev.session_id || null, severity: ev.severity || null, at: ev.at })}\n\n`);
  });
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { clearInterval(ping); unsub(); });
});

export function conflictIfMissing(v, msg) { if (!v) throw conflict('missing', msg); return v; }

// Platform administration (§15.8, D6). Separate authentication from practice
// users, no PHI by default, audited break-glass access with second-admin
// approval and a time limit.
import express from 'express';
import QRCode from 'qrcode';
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { audit, actorFrom, verifyAuditChain } from '../lib/audit.js';
import { limiter } from '../lib/rateLimit.js';
import { cleanName, fullNameProblem } from '../lib/names.js';
import { badRequest, notFound, conflict, forbidden, unauthorized, uuidParam, str, clientIp } from '../lib/http.js';
import { hmac, randomToken, hashPassword, passwordPolicyError, newTotpSecret, encrypt, decrypt, otpauthUrl, safeEqual } from '../lib/crypto.js';
import * as billing from '../services/billing.js';
import { practiceUsage } from '../services/usage.js';
import { PLATFORM_COOKIE, cookieOpts, platformLogin, platformMfa, preMfaPlatformSession, requirePlatform, revokeSession } from '../auth/index.js';

const router = express.Router();
const meta = (req) => ({ ip: clientIp(req), userAgent: req.get('user-agent') });

// ── Bootstrap: first platform admin via one-time token printed at startup (§17.5) ──
let bootstrapToken = config.bootstrapToken;
export async function ensureBootstrapToken() {
  const n = await sys((q) => q.one(`select count(*)::int as n from core.platform_admins`));
  if (n.n > 0) { bootstrapToken = null; return null; }
  if (!bootstrapToken) bootstrapToken = randomToken(18);
  return bootstrapToken;
}

router.get('/bootstrap-status', async (_req, res) => {
  const n = await sys((q) => q.one(`select count(*)::int as n from core.platform_admins`));
  res.json({ needsBootstrap: n.n === 0 });
});

router.post('/bootstrap', limiter('bootstrap', 10, 15 * 60_000), async (req, res) => {
  const b = req.body || {};
  if (!bootstrapToken || !safeEqual(String(b.token || ''), bootstrapToken)) throw forbidden('Invalid bootstrap token.');
  const nameErr = fullNameProblem(b.name);
  if (nameErr) throw badRequest('invalid_name', nameErr);
  const name = cleanName(b.name);
  const email = str(b.email, { min: 3, max: 200, field: 'Email' }).toLowerCase();
  const pwErr = passwordPolicyError(b.password);
  if (pwErr) throw badRequest('weak_password', pwErr);
  await sys(async (q) => {
    const n = await q.one(`select count(*)::int as n from core.platform_admins`);
    if (n.n > 0) throw conflict('already_bootstrapped', 'A platform administrator already exists.');
    const a = await q.one(`insert into core.platform_admins (name, email, password_hash) values ($1,$2,$3) returning id`,
      [name, email, hashPassword(b.password)]);
    await audit(q, { actorType: 'platform_admin', actorId: a.id, action: 'platform.bootstrap', ip: meta(req).ip, userAgent: meta(req).userAgent });
  });
  bootstrapToken = null;
  res.status(201).json({ ok: true });
});

// ── Auth ──
router.post('/login', limiter('platform-login', 20, 15 * 60_000), async (req, res) => {
  const r = await platformLogin(req.body?.email, req.body?.password, meta(req));
  if (!r.ok) return res.status(401).json({ error: r.locked ? 'locked' : 'invalid_credentials',
    message: r.locked ? 'Account temporarily locked.' : 'Email or password is incorrect.' });
  res.cookie(PLATFORM_COOKIE, r.secret, cookieOpts(r.expires.getTime() - Date.now()));
  res.json({ mfaRequired: true, mfaEnrolled: r.mfaEnrolled });
});

router.get('/mfa/setup', async (req, res) => {
  const s = await preMfaPlatformSession(req.cookies?.[PLATFORM_COOKIE]);
  if (!s) throw unauthorized();
  const out = await sys(async (q) => {
    const a = await q.one(`select id, email, mfa_enabled, mfa_secret_enc from core.platform_admins where id = $1`, [s.admin_id]);
    if (a.mfa_enabled) return { enrolled: true };
    let secret = a.mfa_secret_enc ? decrypt(a.mfa_secret_enc) : null;
    if (!secret) {
      secret = newTotpSecret();
      await q(`update core.platform_admins set mfa_secret_enc = $2 where id = $1`, [a.id, encrypt(secret)]);
    }
    return { enrolled: false, secret, url: otpauthUrl(secret, a.email, 'PrimaryCare Intake Platform') };
  });
  if (out.enrolled) return res.json({ enrolled: true });
  res.json({ enrolled: false, secret: out.secret, otpauth: out.url, qrSvg: await QRCode.toString(out.url, { type: 'svg', margin: 1 }) });
});

router.post('/mfa', limiter('platform-mfa', 20, 15 * 60_000), async (req, res) => {
  const r = await platformMfa(req.cookies?.[PLATFORM_COOKIE], String(req.body?.code || ''), meta(req));
  if (!r.ok) {
    if (r.locked) return res.status(423).json({ error: 'locked', message: 'Too many failed attempts. This account is locked for 15 minutes.' });
    return res.status(401).json({ error: 'invalid_code', remaining: r.remaining,
      message: `That code is not valid. Use the current code for this account.${r.remaining != null ? ` ${r.remaining} attempt(s) left before a 15-minute lock.` : ''}` });
  }
  res.json({ ok: true });
});

router.post('/logout', async (req, res) => {
  await revokeSession('platform', req.cookies?.[PLATFORM_COOKIE]);
  res.clearCookie(PLATFORM_COOKIE, { path: '/' });
  res.json({ ok: true });
});

router.use(requirePlatform());

router.get('/me', (req, res) => res.json({ admin: { id: req.platformAdmin.id, name: req.platformAdmin.name, email: req.platformAdmin.email },
  csrf: req.platformAdmin.csrf }));

router.post('/admins', async (req, res) => {
  const nameErr = fullNameProblem(req.body?.name, "the administrator's");
  if (nameErr) throw badRequest('invalid_name', nameErr);
  const name = cleanName(req.body.name);
  const email = str(req.body?.email, { min: 3, max: 200, field: 'Email' }).toLowerCase();
  const pwErr = passwordPolicyError(req.body?.password);
  if (pwErr) throw badRequest('weak_password', pwErr);
  const a = await sys(async (q) => {
    if (await q.one(`select 1 from core.platform_admins where email = $1`, [email])) throw conflict('exists', 'That email is already a platform admin.');
    const r = await q.one(`insert into core.platform_admins (name, email, password_hash) values ($1,$2,$3) returning id`, [name, email, hashPassword(req.body.password)]);
    await audit(q, { ...actorFrom(req), action: 'platform.admin_created', resourceType: 'platform_admin', resourceId: r.id });
    return r;
  });
  res.status(201).json({ id: a.id });
});

// ── Practices (no PHI) ──
router.get('/practices', async (req, res) => {
  const rows = await sys(async (q) => {
    const r = await q(`select p.id, p.name, p.status, p.timezone, p.legal_hold, p.created_at, s.retention_days, s.link_expiry_minutes,
                              s.verification_mode,
                              (select count(*) from core.staff_practice_memberships m where m.practice_id = p.id and m.active)::int as staff_count,
                              (select count(*) from clinical.intake_sessions i where i.practice_id = p.id and i.created_at > now() - interval '30 days')::int as sessions_30d
                       from core.practices p join core.practice_settings s on s.practice_id = p.id order by p.created_at`);
    await audit(q, { ...actorFrom(req), action: 'platform.practices_read' });
    return r;
  });
  res.json(rows);
});

router.post('/practices', async (req, res) => {
  const name = str(req.body?.name, { min: 1, max: 200, field: 'Practice name' });
  const timezone = req.body?.timezone ? str(req.body.timezone, { max: 60, field: 'Timezone' }) : 'America/New_York';
  const adminEmail = str(req.body?.adminEmail, { min: 3, max: 200, field: 'Admin email' }).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail)) throw badRequest('validation_error', 'Enter a valid admin email.');
  const token = randomToken(24);
  const p = await sys(async (q) => {
    const pr = await q.one(`insert into core.practices (name, timezone) values ($1,$2) returning id`, [name, timezone]);
    await q(`insert into core.practice_settings (practice_id, display_name) values ($1,$2)`, [pr.id, name]);
    await q(`insert into core.staff_invitations (practice_id, email, roles, token_hash, invited_by, expires_at)
             values ($1,$2,$3,$4,$5, now() + interval '7 days')`, [pr.id, adminEmail, ['practice_admin'], hmac(token, 'invite'), `platform:${req.platformAdmin.id}`]);
    await billing.ensureAccount(q, pr.id); // free trial starts at onboarding
    await audit(q, { ...actorFrom(req), practiceId: pr.id, action: 'platform.practice_created', resourceType: 'practice', resourceId: pr.id });
    return pr;
  });
  res.status(201).json({ id: p.id, adminInviteUrl: `${config.baseUrl}/staff/#/accept/${token}` });
});

router.post('/practices/:id/invite-admin', async (req, res) => {
  const id = uuidParam(req.params.id);
  const email = str(req.body?.email, { min: 3, max: 200, field: 'Email' }).toLowerCase();
  const token = randomToken(24);
  await sys(async (q) => {
    if (!(await q.one(`select 1 from core.practices where id = $1`, [id]))) throw notFound();
    await q(`insert into core.staff_invitations (practice_id, email, roles, token_hash, invited_by, expires_at)
             values ($1,$2,$3,$4,$5, now() + interval '7 days')`, [id, email, ['practice_admin'], hmac(token, 'invite'), `platform:${req.platformAdmin.id}`]);
    await audit(q, { ...actorFrom(req), practiceId: id, action: 'platform.admin_invited', resourceType: 'practice', resourceId: id });
  });
  res.status(201).json({ inviteUrl: `${config.baseUrl}/staff/#/accept/${token}` });
});

router.put('/practices/:id', async (req, res) => {
  const id = uuidParam(req.params.id);
  const b = req.body || {};
  const status = b.status;
  if (status && !['active', 'suspended', 'deactivated'].includes(status)) throw badRequest('validation_error', 'Invalid status.');
  const retention = b.retentionDays != null ? Number.parseInt(b.retentionDays, 10) : null;
  if (retention != null && !(retention >= 30 && retention <= 365)) throw badRequest('validation_error', 'Retention must be 30-365 days.');
  await sys(async (q) => {
    const before = await q.one(`select p.status, p.legal_hold, s.retention_days from core.practices p join core.practice_settings s on s.practice_id = p.id where p.id = $1`, [id]);
    if (!before) throw notFound();
    if (status) await q(`update core.practices set status = $2 where id = $1`, [id, status]);
    if (typeof b.legalHold === 'boolean') await q(`update core.practices set legal_hold = $2 where id = $1`, [id, b.legalHold]);
    if (retention != null) await q(`update core.practice_settings set retention_days = $2 where practice_id = $1`, [id, retention]);
    if (status && status !== 'active') {
      await q(`update core.staff_sessions set revoked_at = now() where active_practice_id = $1 and revoked_at is null`, [id]);
    }
    await audit(q, { ...actorFrom(req), practiceId: id, action: 'platform.practice_updated', resourceType: 'practice', resourceId: id,
      metadata: { from: before, to: { status: status || before.status, legal_hold: b.legalHold ?? before.legal_hold, retention_days: retention ?? before.retention_days } } });
  });
  res.json({ ok: true });
});

// ── Usage and health (aggregates only) ──
router.get('/usage', async (req, res) => {
  const out = await sys(async (q) => {
    const perPractice = await q(`select p.id, p.name,
        count(s.id) filter (where s.created_at > now() - interval '30 days')::int as sessions_30d,
        count(s.id) filter (where s.status = 'completed' and s.created_at > now() - interval '30 days')::int as completed_30d,
        count(s.id) filter (where s.status = 'stopped_emergency' and s.created_at > now() - interval '30 days')::int as emergencies_30d
      from core.practices p left join clinical.intake_sessions s on s.practice_id = p.id group by p.id order by p.name`);
    const sms = await q.one(`select count(*)::int as messages, coalesce(sum(cost_cents),0)::float as cost_cents,
                                    count(*) filter (where status in ('failed','undelivered'))::int as failed
                             from core.sms_messages where created_at > now() - interval '30 days'`);
    const ai = await q.one(`select count(*)::int as calls, count(*) filter (where validation_status <> 'valid')::int as invalid,
                                   round(avg(latency_ms))::int as avg_latency_ms,
                                   percentile_cont(0.95) within group (order by latency_ms)::int as p95_latency_ms
                            from clinical.ai_interactions where created_at > now() - interval '7 days'`);
    await audit(q, { ...actorFrom(req), action: 'platform.usage_read' });
    return { perPractice, sms, ai };
  });
  res.json(out);
});

router.get('/health', async (req, res) => {
  const out = await sys(async (q) => {
    const jobs = await q(`select * from core.job_runs order by name`);
    const dead = await q(`select job, error, created_at from core.dead_letters order by created_at desc limit 20`);
    const incidents = await q(`select kind, count(*)::int as n, max(created_at) as last from core.ops_incidents
                               where created_at > now() - interval '24 hours' group by kind order by n desc`);
    const alertsUnack = await q.one(`select count(*)::int as n from clinical.safety_alerts where status = 'active' and created_at < now() - interval '2 minutes'`);
    const chain = await verifyAuditChain(q);
    return { jobs, deadLetters: dead, incidents24h: incidents, unacknowledgedAlertsOver2m: alertsUnack.n, auditChain: chain,
      aiProvider: config.ai.provider, aiModel: config.ai.model, smsProvider: config.sms.provider, database: config.databaseUrl ? 'postgresql' : 'pglite' };
  });
  res.json(out);
});

router.get('/config', async (_req, res) => {
  res.json(await sys((q) => q(`select key, value, updated_at from core.platform_config order by key`)));
});

router.put('/config/:key', async (req, res) => {
  const key = String(req.params.key);
  const NUMERIC = { ai_cost_budget_cents_per_session: [0, 10000], billing_trial_days: [1, 365], billing_base_fee_cents: [0, 10_000_000],
    billing_per_active_patient_cents: [0, 100_000] };
  if (!['maintenance_banner', ...Object.keys(NUMERIC)].includes(key)) throw badRequest('validation_error', 'Unknown config key.');
  if (NUMERIC[key]) {
    const v = Number(req.body?.value);
    if (!Number.isInteger(v) || v < NUMERIC[key][0] || v > NUMERIC[key][1]) {
      throw badRequest('validation_error', `Value must be a whole number from ${NUMERIC[key][0]} to ${NUMERIC[key][1]}.`);
    }
    req.body.value = v;
  }
  await sys(async (q) => {
    await q(`update core.platform_config set value = $2, updated_at = now() where key = $1`, [key, JSON.stringify(req.body?.value ?? null)]);
    await audit(q, { ...actorFrom(req), action: 'platform.config_updated', resourceType: 'platform_config', resourceId: key });
  });
  res.json({ ok: true });
});

// ── Billing: active patients per billing cycle, trials, subscriptions ──
router.get('/billing', async (req, res) => {
  const out = await billing.platformOverview();
  await sys((q) => audit(q, { ...actorFrom(req), action: 'platform.billing_read' }));
  res.json(out);
});

// Detailed usage for one practice (aggregates only, shown when the admin clicks Details).
router.get('/practices/:id/usage', async (req, res) => {
  const id = uuidParam(req.params.id);
  if (!(await sys((q) => q.one(`select 1 from core.practices where id = $1`, [id])))) throw notFound();
  const out = await practiceUsage(id, req.query.days);
  await sys((q) => audit(q, { ...actorFrom(req), practiceId: id, action: 'platform.practice_usage_read', metadata: { days: out.days } }));
  res.json(out);
});

router.post('/practices/:id/trial/extend', async (req, res) => {
  res.json(await billing.extendTrial(uuidParam(req.params.id), req.body?.days, actorFrom(req)));
});

router.post('/billing/run', async (req, res) => {
  const r = await billing.runBilling();
  await sys((q) => audit(q, { ...actorFrom(req), action: 'platform.billing_run', metadata: r }));
  res.json(r);
});

// ── Break-glass (§3.2, §14.5) ──
router.get('/break-glass', async (_req, res) => {
  res.json(await sys((q) => q(`select g.*, p.name as practice_name, ra.name as requested_by_name, aa.name as approved_by_name
                               from core.break_glass_grants g join core.practices p on p.id = g.practice_id
                               join core.platform_admins ra on ra.id = g.requested_by
                               left join core.platform_admins aa on aa.id = g.approved_by order by g.created_at desc limit 50`)));
});

router.post('/break-glass', async (req, res) => {
  const practiceId = uuidParam(req.body?.practiceId);
  const reason = str(req.body?.reason, { min: 10, max: 1000, field: 'Reason' });
  const duration = Number.parseInt(req.body?.durationMinutes, 10);
  if (!(duration >= 5 && duration <= 240)) throw badRequest('validation_error', 'Duration must be 5-240 minutes.');
  const g = await sys(async (q) => {
    const r = await q.one(`insert into core.break_glass_grants (practice_id, requested_by, reason, duration_minutes) values ($1,$2,$3,$4) returning id`,
      [practiceId, req.platformAdmin.id, reason, duration]);
    await audit(q, { ...actorFrom(req), practiceId, action: 'breakglass.requested', resourceType: 'break_glass', resourceId: r.id, metadata: { duration } });
    return r;
  });
  res.status(201).json(g);
});

router.post('/break-glass/:id/:decision', async (req, res) => {
  const id = uuidParam(req.params.id);
  const decision = req.params.decision;
  if (!['approve', 'deny', 'revoke'].includes(decision)) throw notFound();
  await sys(async (q) => {
    const g = await q.one(`select * from core.break_glass_grants where id = $1 for update`, [id]);
    if (!g) throw notFound();
    if (decision === 'revoke') {
      if (g.status !== 'approved') throw conflict('not_active', 'Grant is not active.');
      await q(`update core.break_glass_grants set status = 'revoked' where id = $1`, [id]);
    } else {
      if (g.status !== 'pending') throw conflict('not_pending', 'Grant is not pending.');
      if (g.requested_by === req.platformAdmin.id) throw forbidden('A different platform administrator must approve this request.');
      if (decision === 'approve') {
        await q(`update core.break_glass_grants set status = 'approved', approved_by = $2, approved_at = now(),
                   expires_at = now() + (duration_minutes || ' minutes')::interval where id = $1`, [id, req.platformAdmin.id]);
      } else {
        await q(`update core.break_glass_grants set status = 'denied', approved_by = $2, approved_at = now() where id = $1`, [id, req.platformAdmin.id]);
      }
    }
    await audit(q, { ...actorFrom(req), practiceId: g.practice_id, action: `breakglass.${decision}`, resourceType: 'break_glass', resourceId: id });
  });
  res.json({ ok: true });
});

/** Read-only clinical access within an approved, unexpired grant held by the requester. */
router.get('/break-glass/:id/sessions', async (req, res) => {
  const id = uuidParam(req.params.id);
  const g = await sys((q) => q.one(`select * from core.break_glass_grants where id = $1`, [id]));
  if (!g || g.status !== 'approved' || new Date(g.expires_at) < new Date() || g.requested_by !== req.platformAdmin.id) {
    throw forbidden('No active break-glass grant.');
  }
  const rows = await tenant(g.practice_id, async (q) => {
    const r = await q(`select s.id, s.status, s.questions_answered, s.created_at, p.name as patient_name,
                              (select summary_json from clinical.clinical_summaries c where c.session_id = s.id order by version desc limit 1) as summary
                       from clinical.intake_sessions s join identity.session_identity_links l on l.session_id = s.id
                       join identity.patients p on p.id = l.patient_id order by s.created_at desc limit 100`);
    await audit(q, { ...actorFrom(req), practiceId: g.practice_id, action: 'breakglass.clinical_read', resourceType: 'break_glass', resourceId: id,
      metadata: { count: r.length } });
    return r;
  });
  res.json({ grant: { id: g.id, expiresAt: g.expires_at, reason: g.reason }, sessions: rows });
});

export default router;

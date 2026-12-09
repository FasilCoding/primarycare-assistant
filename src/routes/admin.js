// Practice administration (§3.1, §20.1, D6): profile/branding, staff
// invitations and roles, link expiry and verification mode, SMS settings,
// usage reports, audit history and data-subject request support (§14.11).
// Practice admins see no clinical content unless they also hold a clinical role.
import express from 'express';
import { tenant } from '../db/index.js';
import { config } from '../config.js';
import { audit, actorFrom } from '../lib/audit.js';
import { badRequest, notFound, conflict, forbidden, uuidParam, str } from '../lib/http.js';
import { hmac, randomToken, encrypt, decrypt } from '../lib/crypto.js';
import { normalizeUsPhone, maskPhone, last4 } from '../lib/phone.js';
import { requireStaff, requireRole, isClinical } from '../auth/index.js';
import { TERMINAL } from '../services/sessions.js';
import { purgeSession } from '../services/jobs.js';

const router = express.Router();
router.use(requireStaff(), requireRole('practice_admin'));

const ROLES = ['front_desk', 'nurse', 'physician', 'practice_admin'];

router.get('/settings', async (req, res) => {
  const s = await tenant(req.staff.practiceId, (q) => q.one(`select p.name, p.timezone, p.legal_hold, st.* from core.practices p
                                                             join core.practice_settings st on st.practice_id = p.id where p.id = $1`, [req.staff.practiceId]));
  res.json({ name: s.name, timezone: s.timezone, displayName: s.display_name, logoUrl: s.logo_url, linkExpiryMinutes: s.link_expiry_minutes,
    verificationMode: s.verification_mode, smsSender: s.sms_sender, frontDeskCanCallIn: s.front_desk_can_call_in,
    escalationContacts: s.escalation_contacts, retentionDays: s.retention_days, legalHold: s.legal_hold });
});

router.put('/settings', async (req, res) => {
  const b = req.body || {};
  const expiry = Number.parseInt(b.linkExpiryMinutes, 10);
  if (!(expiry >= 15 && expiry <= 120)) throw badRequest('validation_error', 'Link expiry must be 15-120 minutes.');
  if (!['last4', 'last4_dob'].includes(b.verificationMode)) throw badRequest('validation_error', 'Invalid verification mode.');
  const displayName = b.displayName ? str(b.displayName, { max: 100, field: 'Display name' }) : null;
  const logoUrl = b.logoUrl ? str(b.logoUrl, { max: 500, field: 'Logo URL' }) : null;
  if (logoUrl && !/^https:\/\//.test(logoUrl)) throw badRequest('validation_error', 'Logo URL must start with https://');
  const smsSender = b.smsSender ? str(b.smsSender, { max: 30, field: 'SMS sender' }) : null;
  const contacts = b.escalationContacts ? str(b.escalationContacts, { max: 500, field: 'Escalation contacts' }) : '';
  const timezone = b.timezone ? str(b.timezone, { max: 60, field: 'Timezone' }) : 'America/New_York';
  const name = b.name ? str(b.name, { min: 1, max: 200, field: 'Practice name' }) : null;
  await tenant(req.staff.practiceId, async (q) => {
    const before = await q.one(`select * from core.practice_settings where practice_id = $1`, [req.staff.practiceId]);
    await q(`update core.practice_settings set link_expiry_minutes = $2, verification_mode = $3, display_name = $4, logo_url = $5,
               sms_sender = $6, front_desk_can_call_in = $7, escalation_contacts = $8, updated_at = now() where practice_id = $1`,
    [req.staff.practiceId, expiry, b.verificationMode, displayName, logoUrl, smsSender, b.frontDeskCanCallIn === true, contacts]);
    if (name) await q(`update core.practices set name = $2, timezone = $3 where id = $1`, [req.staff.practiceId, name, timezone]);
    const changed = {};
    for (const [k, v] of Object.entries({ link_expiry_minutes: expiry, verification_mode: b.verificationMode,
      front_desk_can_call_in: b.frontDeskCanCallIn === true, display_name: displayName, logo_url: logoUrl, sms_sender: smsSender })) {
      if (before[k] !== v) changed[k] = { from: before[k], to: v };
    }
    if (before.escalation_contacts !== contacts) changed.escalation_contacts = 'updated';
    await audit(q, { ...actorFrom(req), action: 'admin.settings_update', resourceType: 'practice_settings', resourceId: req.staff.practiceId,
      metadata: { changed } });
  });
  res.json({ ok: true });
});

router.get('/staff', async (req, res) => {
  const rows = await tenant(req.staff.practiceId, (q) => q(`
    select u.id, u.name, u.email, u.mfa_enabled, u.active as user_active,
           array_agg(m.role order by m.role) filter (where m.active) as roles,
           bool_or(m.active) as active
    from core.staff_practice_memberships m join core.staff_users u on u.id = m.user_id
    where m.practice_id = $1 group by u.id order by u.name`, [req.staff.practiceId]));
  const invites = await tenant(req.staff.practiceId, (q) => q(`select id, email, roles, expires_at, accepted_at, created_at
                                                               from core.staff_invitations where practice_id = $1 and accepted_at is null
                                                               and expires_at > now() order by created_at desc`, [req.staff.practiceId]));
  res.json({ staff: rows.map((r) => ({ id: r.id, name: r.name, email: r.email, mfaEnabled: r.mfa_enabled, roles: r.roles || [],
    active: r.active && r.user_active })), invitations: invites });
});

function validRoles(roles) {
  if (!Array.isArray(roles) || !roles.length || roles.some((r) => !ROLES.includes(r))) throw badRequest('validation_error', 'Choose at least one valid role.');
  return [...new Set(roles)];
}

router.post('/invitations', async (req, res) => {
  const email = str(req.body?.email, { min: 3, max: 200, field: 'Email' }).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('validation_error', 'Enter a valid email.');
  const roles = validRoles(req.body?.roles);
  const token = randomToken(24);
  const inv = await tenant(req.staff.practiceId, async (q) => {
    const r = await q.one(`insert into core.staff_invitations (practice_id, email, roles, token_hash, invited_by, expires_at)
                           values ($1,$2,$3,$4,$5, now() + interval '7 days') returning id, expires_at`,
    [req.staff.practiceId, email, roles, hmac(token, 'invite'), req.staff.userId]);
    await audit(q, { ...actorFrom(req), action: 'admin.staff_invited', resourceType: 'staff_invitation', resourceId: r.id, metadata: { roles } });
    return r;
  });
  // Email delivery is out of scope for the MVP UI; the link is shown once to the admin to share securely.
  res.status(201).json({ id: inv.id, inviteUrl: `${config.baseUrl}/staff/#/accept/${token}`, expiresAt: inv.expires_at });
});

router.put('/staff/:userId/roles', async (req, res) => {
  const userId = uuidParam(req.params.userId);
  const roles = validRoles(req.body?.roles);
  if (userId === req.staff.userId && !roles.includes('practice_admin')) throw badRequest('validation_error', 'You cannot remove your own admin role.');
  await tenant(req.staff.practiceId, async (q) => {
    const exists = await q.one(`select 1 from core.staff_practice_memberships where user_id = $1 and practice_id = $2`, [userId, req.staff.practiceId]);
    if (!exists) throw notFound();
    await q(`update core.staff_practice_memberships set active = (role = any($3)) where user_id = $1 and practice_id = $2`,
      [userId, req.staff.practiceId, roles]);
    for (const role of roles) {
      await q(`insert into core.staff_practice_memberships (user_id, practice_id, role) values ($1,$2,$3)
               on conflict (user_id, practice_id, role) do update set active = true`, [userId, req.staff.practiceId, role]);
    }
    await audit(q, { ...actorFrom(req), action: 'admin.roles_update', resourceType: 'staff_user', resourceId: userId, metadata: { roles } });
  });
  res.json({ ok: true });
});

router.post('/staff/:userId/deactivate', async (req, res) => {
  const userId = uuidParam(req.params.userId);
  if (userId === req.staff.userId) throw badRequest('validation_error', 'You cannot deactivate yourself.');
  await tenant(req.staff.practiceId, async (q) => {
    const r = await q(`update core.staff_practice_memberships set active = false where user_id = $1 and practice_id = $2 returning id`,
      [userId, req.staff.practiceId]);
    if (!r.length) throw notFound();
    // Revoke the user's active sessions for prompt deprovisioning (§18.2).
    await q(`update core.staff_sessions set revoked_at = now() where user_id = $1 and active_practice_id = $2 and revoked_at is null`,
      [userId, req.staff.practiceId]);
    await audit(q, { ...actorFrom(req), action: 'admin.staff_deactivated', resourceType: 'staff_user', resourceId: userId });
  });
  res.json({ ok: true });
});

router.get('/usage', async (req, res) => {
  const days = Math.min(365, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
  const out = await tenant(req.staff.practiceId, async (q) => {
    const byStatus = await q(`select status, count(*)::int as n from clinical.intake_sessions
                              where created_at > now() - ($1 || ' days')::interval group by status`, [String(days)]);
    const agg = await q.one(`select count(*)::int as sessions,
                                    round(avg(questions_answered) filter (where status = 'completed'), 2) as avg_questions,
                                    round(avg(extract(epoch from (completed_at - started_at)) / 60) filter (where status = 'completed'), 1) as avg_minutes
                             from clinical.intake_sessions where created_at > now() - ($1 || ' days')::interval`, [String(days)]);
    const sms = await q.one(`select count(*)::int as messages, coalesce(sum(segments),0)::int as segments, coalesce(sum(cost_cents),0)::float as cost_cents,
                                    count(*) filter (where status = 'delivered')::int as delivered,
                                    count(*) filter (where status in ('failed','undelivered'))::int as failed
                             from core.sms_messages where created_at > now() - ($1 || ' days')::interval`, [String(days)]);
    const ai = await q.one(`select count(*)::int as calls, coalesce(sum(input_tokens),0)::int as input_tokens, coalesce(sum(output_tokens),0)::int as output_tokens,
                                   count(*) filter (where validation_status <> 'valid')::int as invalid
                            from clinical.ai_interactions where created_at > now() - ($1 || ' days')::interval`, [String(days)]);
    const alerts = await q.one(`select count(*)::int as total, count(*) filter (where resolution_category = 'false_positive')::int as false_positives,
                                       round(avg(extract(epoch from (acknowledged_at - created_at))) filter (where acknowledged_at is not null))::int as avg_ack_seconds
                                from clinical.safety_alerts where created_at > now() - ($1 || ' days')::interval`, [String(days)]);
    await audit(q, { ...actorFrom(req), action: 'admin.usage_read', metadata: { days } });
    return { days, byStatus, ...agg, sms, ai, alerts };
  });
  // AI cost estimate at list prices for the configured model (USD per MTok).
  const PRICES = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5] };
  const [pin, pout] = PRICES[config.ai.model] || [0, 0];
  out.ai.estimated_cost_usd = Number(((out.ai.input_tokens * pin + out.ai.output_tokens * pout) / 1e6).toFixed(2));
  res.json(out);
});

router.get('/audit', async (req, res) => {
  const rows = await tenant(req.staff.practiceId, (q) => q(`
    select a.timestamp, a.actor_type, a.action, a.resource_type, a.metadata, u.name as actor_name
    from core.audit_logs a left join core.staff_users u on u.id::text = a.actor_id
    where a.practice_id = $1 and (a.action like 'admin.%' or a.action like 'staff.%' or a.action like 'auth.%' or a.action like 'dsr.%')
    order by a.seq desc limit 200`, [req.staff.practiceId]));
  res.json(rows);
});

// ── Data subject requests (§14.11) ──
router.get('/patients', async (req, res) => {
  const phone = normalizeUsPhone(String(req.query.phone || ''));
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid US phone number.');
  const rows = await tenant(req.staff.practiceId, async (q) => {
    const r = await q(`select p.id, p.name, p.phone_last4, p.created_at,
                              (select count(*) from identity.session_identity_links l where l.patient_id = p.id)::int as sessions
                       from identity.patients p where p.phone_hash = $1 order by p.created_at desc`, [hmac(phone, 'phone')]);
    await audit(q, { ...actorFrom(req), action: 'dsr.patient_search', metadata: { results: r.length } });
    return r;
  });
  res.json(rows.map((r) => ({ id: r.id, name: r.name, maskedPhone: maskPhone(r.phone_last4), createdAt: r.created_at, sessions: r.sessions })));
});

router.post('/patients/:id/correct', async (req, res) => {
  const id = uuidParam(req.params.id);
  const note = str(req.body?.verificationNote, { min: 5, max: 500, field: 'Verification note' });
  const name = req.body?.name ? str(req.body.name, { min: 1, max: 100, field: 'Name' }) : null;
  const phone = req.body?.phone ? normalizeUsPhone(String(req.body.phone)) : null;
  if (req.body?.phone && !phone) throw badRequest('invalid_phone', 'Enter a valid US phone number.');
  await tenant(req.staff.practiceId, async (q) => {
    const p = await q.one(`select id from identity.patients where id = $1`, [id]);
    if (!p) throw notFound();
    if (name) await q(`update identity.patients set name = $2, updated_at = now() where id = $1`, [id, name]);
    if (phone) await q(`update identity.patients set phone_enc = $2, phone_hash = $3, phone_last4 = $4, updated_at = now() where id = $1`,
      [id, encrypt(phone), hmac(phone, 'phone'), last4(phone)]);
    await q(`insert into core.dsr_requests (practice_id, patient_id, type, requested_by, verification_note, response_note)
             values ($1,$2,'correction',$3,$4,$5)`, [req.staff.practiceId, id, req.staff.userId, note,
      `fields: ${[name && 'name', phone && 'phone'].filter(Boolean).join(', ')}`]);
    await audit(q, { ...actorFrom(req), action: 'dsr.identity_corrected', resourceType: 'patient', resourceId: id,
      metadata: { fields: [name && 'name', phone && 'phone'].filter(Boolean) } });
  });
  res.json({ ok: true });
});

router.post('/patients/:id/export', async (req, res) => {
  if (!isClinical(req.staff)) throw forbidden('Exporting clinical content requires a clinical role in addition to practice admin.');
  const id = uuidParam(req.params.id);
  const note = str(req.body?.verificationNote, { min: 5, max: 500, field: 'Verification note' });
  const data = await tenant(req.staff.practiceId, async (q) => {
    const p = await q.one(`select id, name, phone_enc, created_at from identity.patients where id = $1`, [id]);
    if (!p) throw notFound();
    const links = await q(`select session_id from identity.session_identity_links where patient_id = $1`, [id]);
    const sessions = [];
    for (const l of links) {
      const s = await q.one(`select id, status, created_at, completed_at from clinical.intake_sessions where id = $1`, [l.session_id]);
      if (!s) continue;
      const qa = await q(`select q.question_number, q.text, r.response_value, r.additional_text, r.declined, r.revision, r.submitted_at
                          from clinical.intake_questions q join clinical.intake_responses r on r.question_id = q.id
                          where q.session_id = $1 order by q.question_number, r.revision`, [s.id]);
      const sums = await q(`select version, summary_json, review_status, reviewed_by_name, reviewed_at from clinical.clinical_summaries
                            where session_id = $1 order by version`, [s.id]);
      const notes = await q(`select author_name, note, created_at from clinical.physician_notes where session_id = $1 order by created_at`, [s.id]);
      sessions.push({ ...s, answers: qa, summaries: sums, notes });
    }
    const consents = await q(`select type, version, granted, granted_at from identity.consents where patient_id = $1 order by granted_at`, [id]);
    await q(`insert into core.dsr_requests (practice_id, patient_id, type, requested_by, verification_note) values ($1,$2,'access_export',$3,$4)`,
      [req.staff.practiceId, id, req.staff.userId, note]);
    await audit(q, { ...actorFrom(req), action: 'dsr.export', resourceType: 'patient', resourceId: id, metadata: { sessions: sessions.length } });
    return { patient: { name: p.name, phone: decrypt(p.phone_enc), createdAt: p.created_at }, sessions, consents };
  });
  res.set('Content-Disposition', `attachment; filename="patient-export-${id.slice(0, 8)}.json"`);
  res.json({ notice: 'Export generated for a patient access request. Handle per practice policy.', ...data });
});

router.post('/patients/:id/purge', async (req, res) => {
  const id = uuidParam(req.params.id);
  const note = str(req.body?.verificationNote, { min: 5, max: 500, field: 'Verification note' });
  const result = await tenant(req.staff.practiceId, async (q) => {
    const practice = await q.one(`select legal_hold from core.practices where id = $1`, [req.staff.practiceId]);
    if (practice.legal_hold) throw conflict('legal_hold', 'A legal hold is active for this practice; purge is suspended.');
    const links = await q(`select session_id from identity.session_identity_links where patient_id = $1`, [id]);
    if (!links.length && !(await q.one(`select 1 from identity.patients where id = $1`, [id]))) throw notFound();
    for (const l of links) {
      const s = await q.one(`select status, legal_hold from clinical.intake_sessions where id = $1`, [l.session_id]);
      if (s?.legal_hold) throw conflict('legal_hold', 'A session for this patient is under legal hold.');
      if (s && !TERMINAL.has(s.status)) throw conflict('session_active', 'Cancel the active intake before purging.');
    }
    for (const l of links) await purgeSession(q, l.session_id);
    await q(`delete from identity.consents where patient_id = $1 and type <> 'sms_consent'`, [id]);
    await q(`delete from identity.patients where id = $1`, [id]);
    await q(`insert into core.dsr_requests (practice_id, patient_id, type, requested_by, verification_note, response_note)
             values ($1,$2,'purge',$3,$4,$5)`, [req.staff.practiceId, id, req.staff.userId, note, `${links.length} sessions purged`]);
    await audit(q, { ...actorFrom(req), action: 'dsr.purge', resourceType: 'patient', resourceId: id, metadata: { sessions: links.length } });
    return { sessions: links.length };
  });
  res.json({ ok: true, ...result });
});

router.post('/sessions/:id/legal-hold', async (req, res) => {
  const id = uuidParam(req.params.id);
  const hold = req.body?.hold === true;
  await tenant(req.staff.practiceId, async (q) => {
    const r = await q(`update clinical.intake_sessions set legal_hold = $2 where id = $1 returning id`, [id, hold]);
    if (!r.length) throw notFound();
    await audit(q, { ...actorFrom(req), sessionId: id, action: hold ? 'retention.legal_hold_set' : 'retention.legal_hold_released',
      resourceType: 'intake_session', resourceId: id });
  });
  res.json({ ok: true, hold });
});

export default router;

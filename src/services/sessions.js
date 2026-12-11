// Session lifecycle, state machine and staff-side session operations
// (§5, §6, §9, §16). All transitions are validated server-side and audited.
import { cleanName, patientNameProblem } from '../lib/names.js';
import QRCode from 'qrcode';
import { tenant } from '../db/index.js';
import { config } from '../config.js';
import { randomToken, hmac, encrypt } from '../lib/crypto.js';
import { normalizeUsPhone, last4 } from '../lib/phone.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, notFound, forbidden, tooMany, log } from '../lib/http.js';
import { getSmsProvider, INVITE_TEMPLATE, segmentsFor } from './sms.js';
import { notify, publish } from './notifications.js';
import { scheduleSummary } from './summaries.js';

export const TERMINAL = new Set(['completed', 'stopped_patient_called_in', 'stopped_emergency', 'stopped_by_patient', 'expired', 'cancelled']);
export const ACTIVE = new Set(['link_sent', 'started', 'in_progress']);

// §16.2 allowed transitions.
const TRANSITIONS = {
  created: ['link_sent', 'cancelled'],
  link_sent: ['started', 'stopped_patient_called_in', 'expired', 'cancelled', 'link_sent'],
  started: ['in_progress', 'stopped_patient_called_in', 'expired', 'cancelled', 'stopped_by_patient', 'stopped_emergency'],
  in_progress: ['in_progress', 'completed', 'stopped_patient_called_in', 'stopped_emergency', 'stopped_by_patient', 'expired', 'cancelled'],
};

export function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) throw conflict('invalid_transition', `Session cannot move from ${from} to ${to}.`, { status: from });
}

export function linkUrl(token) {
  return `${config.baseUrl}/i/${token}`;
}

async function settingsFor(q, practiceId) {
  return q.one(`select s.*, p.name as practice_name, p.status as practice_status
                from core.practice_settings s join core.practices p on p.id = s.practice_id where s.practice_id = $1`, [practiceId]);
}

async function issueToken(q, practiceId, sessionId, expiresAt, actor) {
  // Revoke any previous active/used token for this session (§6.4 resend).
  await q(`update clinical.session_tokens set status = 'revoked', revoked_at = now(), revoked_by = $2
           where session_id = $1 and status in ('active','used')`, [sessionId, actor]);
  const token = randomToken(16);
  await q(`insert into clinical.session_tokens (practice_id, session_id, token_hash, token_prefix, expires_at)
           values ($1,$2,$3,$4,$5)`, [practiceId, sessionId, hmac(token), token.slice(0, 4), expiresAt]);
  return token;
}

/** Register a patient and create an intake session (§5.1, §4 steps 2-4). */
export async function createSession(staff, input) {
  const name = cleanName(input.name);
  const nameProblem = patientNameProblem(name);
  if (nameProblem) throw badRequest('invalid_name', nameProblem);
  const phone = normalizeUsPhone(String(input.phone || ''));
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid US mobile number.');
  if (input.smsConsent !== true) throw badRequest('consent_required', 'SMS consent is required before sending the link.');
  if (input.readBackConfirmed !== true) throw badRequest('readback_required', 'Confirm the phone number by reading it back to the patient.');

  const result = await tenant(staff.practiceId, async (q) => {
    const settings = await settingsFor(q, staff.practiceId);
    if (!settings || settings.practice_status !== 'active') throw forbidden('This practice is not active.');
    let dob = null;
    if (settings.verification_mode === 'last4_dob') {
      dob = String(input.dob || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(dob)) || new Date(dob) > new Date()) {
        throw badRequest('dob_required', 'Date of birth is required for identity verification at this practice.');
      }
    }
    const phoneHash = hmac(phone, 'phone');

    // Duplicate-phone warning (§5.1, §5.4).
    const dup = await q(`select s.id, s.status from clinical.intake_sessions s
                         join identity.session_identity_links l on l.session_id = s.id
                         join identity.patients p on p.id = l.patient_id
                         where p.phone_hash = $1 and s.status in ('created','link_sent','started','in_progress')`, [phoneHash]);
    if (dup.length && input.overrideDuplicate !== true) {
      throw conflict('duplicate_active_session', 'Another active intake exists for this phone number. Cancel it or confirm an override.',
        { active_sessions: dup.map((d) => ({ id: d.id, status: d.status })) });
    }

    let patient = await q.one(`select id from identity.patients where phone_hash = $1 and lower(name) = lower($2)`, [phoneHash, name]);
    if (patient) {
      if (dob) await q(`update identity.patients set dob_enc = $2, updated_at = now() where id = $1`, [patient.id, encrypt(dob)]);
    } else {
      patient = await q.one(`insert into identity.patients (practice_id, name, phone_enc, phone_hash, phone_last4, dob_enc)
                             values ($1,$2,$3,$4,$5,$6) returning id`,
      [staff.practiceId, name, encrypt(phone), phoneHash, last4(phone), dob ? encrypt(dob) : null]);
    }

    const session = await q.one(`insert into clinical.intake_sessions (practice_id, status, created_by, safety_rule_version)
                                 values ($1, 'created', $2, $3) returning *`,
    [staff.practiceId, staff.userId, (await import('../safety/rules.js')).SAFETY_RULE_VERSION]);
    await q(`insert into identity.session_identity_links (session_id, patient_id, practice_id) values ($1,$2,$3)`,
      [session.id, patient.id, staff.practiceId]);
    await q(`insert into identity.consents (practice_id, session_id, patient_id, type, version, granted, recorded_by, phone_hash, ip, user_agent)
             values ($1,$2,$3,'sms_consent',$4,true,$5,$6,$7,$8)`,
    [staff.practiceId, session.id, patient.id, config.sms.consentVersion, staff.userId, phoneHash, staff.ip, staff.userAgent]);

    const optedOut = !!(await q.one(`select 1 from core.sms_opt_outs where phone_hash = $1`, [phoneHash]));
    const base = { practiceId: staff.practiceId, actorType: 'staff', actorId: staff.userId, sessionId: session.id, ip: staff.ip, userAgent: staff.userAgent };
    await audit(q, { ...base, action: 'session.create', resourceType: 'intake_session', resourceId: session.id,
      metadata: { duplicate_override: dup.length > 0, sms_opted_out: optedOut } });
    await audit(q, { ...base, action: 'consent.record', resourceType: 'consent', metadata: { type: 'sms_consent', version: config.sms.consentVersion } });
    return { session, phone, optedOut, duplicateOverride: dup.length > 0 };
  });

  let sms = null;
  if (!result.optedOut) {
    sms = await sendInvite(staff, result.session.id, result.phone, { isResend: false });
  }
  publish(staff.practiceId, { type: 'session_updated', session_id: result.session.id });
  return { sessionId: result.session.id, sms, optedOut: result.optedOut, duplicateOverride: result.duplicateOverride };
}

/**
 * Issue a token, send the SMS and move to link_sent (§6.4, §6.5).
 * Called for the first send and for resends.
 */
export async function sendInvite(staff, sessionId, phone, { isResend }) {
  const prep = await tenant(staff.practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [sessionId]);
    if (!s) throw notFound();
    if (TERMINAL.has(s.status)) throw conflict('session_terminal', 'This session has ended. Create a new session.');
    if (isResend) {
      if (s.resend_count >= config.session.maxResends) throw tooMany('Resend limit reached (3). Create a new session or use the QR code.');
      if (s.link_sent_at && Date.now() - new Date(s.link_sent_at).getTime() < config.session.resendMinSeconds * 1000) {
        throw tooMany('Please wait at least 60 seconds between resends.');
      }
    }
    const settings = await settingsFor(q, staff.practiceId);
    const expiresAt = new Date(Date.now() + settings.link_expiry_minutes * 60000);
    const token = await issueToken(q, staff.practiceId, sessionId, expiresAt, staff.userId);
    return { s, token, expiresAt };
  });

  const body = INVITE_TEMPLATE(linkUrl(prep.token));
  let providerResult = null;
  let error = null;
  try {
    providerResult = await getSmsProvider().send(phone, body);
  } catch (e) {
    error = { code: e.code || 'send_failed', message: String(e.message || 'SMS send failed').slice(0, 200) };
    log.warn('sms_send_failed', { session_id: sessionId, code: error.code });
  }

  return tenant(staff.practiceId, async (q) => {
    const segments = segmentsFor(body);
    const sms = await q.one(`insert into core.sms_messages (practice_id, session_id, kind, provider, provider_message_id, template_version,
                               to_hash, status, error_code, error_message, segments, cost_cents, sent_at)
                             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, case when $8 = 'failed' then null else now() end)
                             returning id, status, error_code, error_message`,
    [staff.practiceId, sessionId, isResend ? 'resend' : 'invite', getSmsProvider().name, providerResult?.providerMessageId || null,
      config.sms.templateVersion, hmac(phone, 'phone'), error ? 'failed' : providerResult.status, error?.code || null,
      error?.message || null, segments, error ? 0 : segments * config.sms.costPerSegmentCents]);

    const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [sessionId]);
    if (!error && !TERMINAL.has(s.status)) {
      // created -> link_sent; a resend keeps link_sent/started/in_progress unchanged (§16.3).
      const to = s.status === 'created' ? 'link_sent' : s.status;
      if (to === 'link_sent') assertTransition(s.status, 'link_sent');
      await q(`update clinical.intake_sessions set status = $2, link_sent_at = now(), expires_at = $3,
                 resend_count = resend_count + $4, version = version + 1 where id = $1`,
      [sessionId, to, prep.expiresAt, isResend ? 1 : 0]);
    }
    // On failure the undelivered token stays unknown to anyone; staff can retry or use the QR fallback.
    await audit(q, { practiceId: staff.practiceId, actorType: 'staff', actorId: staff.userId, sessionId, ip: staff.ip,
      userAgent: staff.userAgent, action: isResend ? 'link.resend' : 'link.send', resourceType: 'sms_message', resourceId: sms.id,
      metadata: { status: sms.status, error_code: sms.error_code } });
    return sms;
  });
}

export async function resendInvite(staff, sessionId) {
  const phone = await tenant(staff.practiceId, async (q) => {
    const row = await q.one(`select p.phone_enc, p.phone_hash from identity.session_identity_links l
                             join identity.patients p on p.id = l.patient_id where l.session_id = $1`, [sessionId]);
    if (!row) throw notFound();
    if (await q.one(`select 1 from core.sms_opt_outs where phone_hash = $1`, [row.phone_hash])) {
      throw conflict('sms_opted_out', 'This number replied STOP. Use the QR code or read the link aloud instead.');
    }
    const { decrypt } = await import('../lib/crypto.js');
    return decrypt(row.phone_enc);
  });
  const sms = await sendInvite(staff, sessionId, phone, { isResend: true });
  publish(staff.practiceId, { type: 'session_updated', session_id: sessionId });
  return sms;
}

/** In-person fallback (§4, §5.2): issue a fresh link and render it as a QR code. Audited. */
export async function qrFallback(staff, sessionId) {
  const out = await tenant(staff.practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [sessionId]);
    if (!s) throw notFound();
    if (!['created', 'link_sent'].includes(s.status)) {
      throw conflict('qr_not_available', 'The QR code is available only before the patient starts. Use Resend to reissue the link.');
    }
    const settings = await settingsFor(q, staff.practiceId);
    const expiresAt = new Date(Date.now() + settings.link_expiry_minutes * 60000);
    const token = await issueToken(q, staff.practiceId, sessionId, expiresAt, staff.userId);
    await q(`update clinical.intake_sessions set status = 'link_sent', link_sent_at = coalesce(link_sent_at, now()),
               expires_at = $2, version = version + 1 where id = $1`, [sessionId, expiresAt]);
    await audit(q, { practiceId: staff.practiceId, actorType: 'staff', actorId: staff.userId, sessionId, ip: staff.ip,
      userAgent: staff.userAgent, action: 'link.qr_display', resourceType: 'intake_session', resourceId: sessionId });
    return { token, expiresAt };
  });
  const url = linkUrl(out.token);
  const svg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
  publish(staff.practiceId, { type: 'session_updated', session_id: sessionId });
  return { url, svg, expiresAt: out.expiresAt };
}

const TERMINATION = {
  patient_called_in: { status: 'stopped_patient_called_in', completion: 'stopped_by_staff' },
  staff_cancelled: { status: 'cancelled', completion: 'cancelled' },
  link_invalidated: { status: 'cancelled', completion: 'cancelled' },
  patient_ended: { status: 'stopped_by_patient', completion: 'patient_ended' },
  expired: { status: 'expired', completion: 'expired' },
  emergency: { status: 'stopped_emergency', completion: 'emergency_stop' },
};

/**
 * Terminate a session inside an existing transaction. Idempotent.
 * @returns { changed, session, idempotent }
 */
export async function terminateInTx(q, practiceId, sessionId, reason, actor) {
  const def = TERMINATION[reason];
  const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [sessionId]);
  if (!s) throw notFound();

  if (reason === 'patient_called_in') {
    if (s.status === 'stopped_patient_called_in') return { changed: false, idempotent: true, session: s };
    if (s.status === 'stopped_emergency') {
      // §9.5: never downgrade an emergency; record the called-in event separately.
      if (!s.patient_called_in_at) {
        const upd = await q.one(`update clinical.intake_sessions set patient_called_in_by = $2, patient_called_in_role = $3,
                                   patient_called_in_at = now(), version = version + 1 where id = $1 returning *`,
        [sessionId, actor.id, actor.role]);
        return { changed: true, idempotent: false, session: upd, emergencyPreserved: true };
      }
      return { changed: false, idempotent: true, session: s, emergencyPreserved: true };
    }
  }
  if (TERMINAL.has(s.status)) {
    if (s.status === def.status) return { changed: false, idempotent: true, session: s };
    throw conflict('session_terminal', 'This session has already ended.', { status: s.status });
  }
  // Invalidate on a not-yet-sent session behaves like cancel.
  assertTransition(s.status, def.status);

  const calledIn = reason === 'patient_called_in';
  const upd = await q.one(`update clinical.intake_sessions set status = $2, termination_reason = $3, terminated_by = $4,
                             terminated_by_role = $5, terminated_at = now(), completed_at = coalesce(completed_at, now()),
                             patient_called_in_by = case when $6 then $4 else patient_called_in_by end,
                             patient_called_in_role = case when $6 then $5 else patient_called_in_role end,
                             patient_called_in_at = case when $6 then now() else patient_called_in_at end,
                             summary_status = case when questions_answered > 0 then 'pending' else summary_status end,
                             version = version + 1
                           where id = $1 returning *`,
  [sessionId, def.status, reason, actor.id, actor.role, calledIn]);
  await q(`update clinical.session_tokens set status = case when $2 = 'expired' then 'expired' else 'revoked' end,
             revoked_at = now(), revoked_by = $3 where session_id = $1 and status in ('active','used')`,
  [sessionId, reason, actor.id]);
  return { changed: true, idempotent: false, session: upd };
}

function staffActor(staff) {
  const clinical = ['physician', 'nurse'].find((r) => staff.roles.includes(r));
  return { id: staff.userId, role: clinical || staff.roles[0] };
}

/** Patient Called In (§9). Physician/nurse by default; front desk only when the practice allows. */
export async function patientCalledIn(staff, sessionId) {
  const res = await tenant(staff.practiceId, async (q) => {
    const settings = await settingsFor(q, staff.practiceId);
    const allowed = staff.roles.includes('physician') || staff.roles.includes('nurse')
      || (staff.roles.includes('front_desk') && settings.front_desk_can_call_in);
    if (!allowed) throw forbidden('You do not have permission to call the patient in.');
    const r = await terminateInTx(q, staff.practiceId, sessionId, 'patient_called_in', staffActor(staff));
    if (r.changed) {
      await audit(q, { practiceId: staff.practiceId, actorType: 'staff', actorId: staff.userId, sessionId, ip: staff.ip,
        userAgent: staff.userAgent, action: 'session.patient_called_in', resourceType: 'intake_session', resourceId: sessionId,
        metadata: { role: staffActor(staff).role, emergency_preserved: !!r.emergencyPreserved } });
      await notify(q, staff.practiceId, { type: 'patient_called_in', audience: 'all', sessionId });
    }
    return r;
  });
  if (res.changed && !res.emergencyPreserved && res.session.questions_answered > 0) scheduleSummary(staff.practiceId, sessionId);
  return res;
}

export async function cancelSession(staff, sessionId, mode = 'cancel') {
  const reason = mode === 'invalidate' ? 'link_invalidated' : 'staff_cancelled';
  const res = await tenant(staff.practiceId, async (q) => {
    const r = await terminateInTx(q, staff.practiceId, sessionId, reason, staffActor(staff));
    if (r.changed) {
      await audit(q, { practiceId: staff.practiceId, actorType: 'staff', actorId: staff.userId, sessionId, ip: staff.ip,
        userAgent: staff.userAgent, action: mode === 'invalidate' ? 'link.invalidate' : 'session.cancel',
        resourceType: 'intake_session', resourceId: sessionId });
      await notify(q, staff.practiceId, { type: 'session_cancelled', audience: 'all', sessionId });
    }
    return r;
  });
  if (res.changed && res.session.questions_answered > 0) scheduleSummary(staff.practiceId, sessionId);
  return res;
}

/** Called by the scheduled job for sessions past expires_at (§6.4). */
export async function expireSession(practiceId, sessionId) {
  const res = await tenant(practiceId, async (q) => {
    const s = await q.one(`select status, expires_at from clinical.intake_sessions where id = $1`, [sessionId]);
    if (!s || TERMINAL.has(s.status) || !s.expires_at || new Date(s.expires_at) > new Date()) return null;
    if (s.status === 'created') return null; // never sent; nothing to expire
    const r = await terminateInTx(q, practiceId, sessionId, 'expired', { id: 'system', role: 'system' });
    if (r.changed) {
      await audit(q, { practiceId, actorType: 'system', actorId: 'expiry_job', sessionId, action: 'session.expire',
        resourceType: 'intake_session', resourceId: sessionId });
      await notify(q, practiceId, { type: 'session_expired', audience: 'all', sessionId });
    }
    return r;
  });
  if (res?.changed && res.session.questions_answered > 0) scheduleSummary(practiceId, sessionId);
  return res;
}

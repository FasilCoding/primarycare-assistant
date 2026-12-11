// Patient intake flow (§6.1-§6.3, §7, §8, §15.9). Token-scoped access only.
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { hmac, randomToken, safeEqual, decrypt } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, HttpError, log } from '../lib/http.js';
import { evaluateAll, stopsIntake, responseText, instructionFor, alertTypeFor } from '../safety/engine.js';
import { detectInjection, EXCLUSIVE_OPTION } from '../ai/validate.js';
import { decideNext } from '../ai/engine.js';
import { notify } from './notifications.js';
import { TERMINAL, terminateInTx, expireSession } from './sessions.js';
import { loadHistory, prepareForAi, persistInteractions, scheduleSummary } from './summaries.js';
import { recordUsage } from './billing.js';

export const INITIAL_QUESTION = 'What brings you in today?';
export const PREFER_NOT = 'Prefer not to answer';

const neutral = () => new HttpError(404, 'link_inactive', 'This link is no longer active. Please contact the front desk.');

/** Resolve a URL token to its token row and session (cross-tenant lookup by hash only). */
async function resolveToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(token)) return null;
  return sys(async (q) => q.one(`select t.*, s.status as session_status, s.practice_id as sp
                                 from clinical.session_tokens t join clinical.intake_sessions s on s.id = t.session_id
                                 where t.token_hash = $1`, [hmac(token)]));
}

async function practiceBranding(q, practiceId) {
  return q.one(`select coalesce(s.display_name, p.name) as name, s.logo_url, s.verification_mode, p.status
                from core.practices p join core.practice_settings s on s.practice_id = p.id where p.id = $1`, [practiceId]);
}

/** Landing-page data. A GET/open never starts the session or consumes the token (§6.2). */
export async function openLink(token, deviceSecret) {
  const t = await resolveToken(token);
  if (!t || t.status === 'revoked' || TERMINAL.has(t.session_status)) throw neutral();
  if (t.status === 'expired' || new Date(t.expires_at) < new Date()) {
    await expireSession(t.practice_id, t.session_id).catch(() => {});
    throw neutral();
  }
  return tenant(t.practice_id, async (q) => {
    const brand = await practiceBranding(q, t.practice_id);
    if (!brand || brand.status !== 'active') throw neutral();
    let state = 'ready';
    if (t.locked_at) state = 'locked';
    else if (t.status === 'used') {
      state = deviceSecret && t.device_hash && safeEqual(hmac(deviceSecret, 'device'), t.device_hash) ? 'resume' : 'bound_elsewhere';
    }
    return { state, practice: { name: brand.name, logoUrl: brand.logo_url }, verificationMode: brand.verification_mode };
  });
}

/** Record AI-disclosure, emergency-disclaimer and NPP acknowledgments (§7.2, §14.3). */
export async function acknowledge(token, { acknowledged }, meta) {
  if (acknowledged !== true) throw badRequest('acknowledgment_required', 'Please check the box to continue.');
  const t = await resolveToken(token);
  if (!t || t.status !== 'active' || TERMINAL.has(t.session_status) || new Date(t.expires_at) < new Date()) throw neutral();
  await tenant(t.practice_id, async (q) => {
    const link = await q.one(`select patient_id from identity.session_identity_links where session_id = $1`, [t.session_id]);
    for (const type of ['ai_disclosure', 'emergency_disclaimer', 'npp_reference']) {
      await q(`insert into identity.consents (practice_id, session_id, patient_id, type, version, granted, recorded_by, ip, user_agent)
               values ($1,$2,$3,$4,$5,true,'patient',$6,$7)`,
      [t.practice_id, t.session_id, link?.patient_id, type, config.consentVersions[type], meta.ip, meta.userAgent]);
    }
    await audit(q, { practiceId: t.practice_id, actorType: 'patient', sessionId: t.session_id, ip: meta.ip, userAgent: meta.userAgent,
      action: 'consent.record', resourceType: 'consent', metadata: { types: ['ai_disclosure', 'emergency_disclaimer', 'npp_reference'] } });
  });
  return { ok: true };
}

/** Identity verification (§6.3). Returns { deviceSecret, expiresAt } on success. */
export async function verifyIdentity(token, input, meta) {
  const t = await resolveToken(token);
  if (!t || TERMINAL.has(t.session_status) || ['revoked', 'expired'].includes(t.status) || new Date(t.expires_at) < new Date()) throw neutral();
  if (t.status === 'used') throw conflict('bound_elsewhere', 'This link was already opened on another device. Please ask the front desk to send a new link.');
  if (t.locked_at) throw new HttpError(423, 'locked', 'Too many attempts. Please contact the front desk.');

  return tenant(t.practice_id, async (q) => {
    const acked = await q.one(`select 1 from identity.consents where session_id = $1 and type = 'ai_disclosure' and granted`, [t.session_id]);
    if (!acked) throw badRequest('acknowledgment_required', 'Please read and accept the notice first.');
    const windowStart = new Date(Date.now() - config.session.verifyWindowMinutes * 60000);
    const fails = await q.one(`select count(*)::int as n from clinical.verify_attempts where token_id = $1 and not success and created_at > $2`,
      [t.id, windowStart]);
    if (fails.n >= config.session.verifyMaxAttempts) throw new HttpError(423, 'locked', 'Too many attempts. Please contact the front desk.');

    const p = await q.one(`select p.phone_last4, p.dob_enc, l.patient_id from identity.session_identity_links l
                           join identity.patients p on p.id = l.patient_id where l.session_id = $1`, [t.session_id]);
    const settings = await practiceBranding(q, t.practice_id);
    let ok = typeof input.last4 === 'string' && /^\d{4}$/.test(input.last4) && safeEqual(input.last4, p.phone_last4);
    if (ok && settings.verification_mode === 'last4_dob') {
      const dob = p.dob_enc ? decrypt(p.dob_enc) : null;
      ok = !!dob && typeof input.dob === 'string' && safeEqual(input.dob, dob);
    }
    await q(`insert into clinical.verify_attempts (practice_id, token_id, ip, success) values ($1,$2,$3,$4)`,
      [t.practice_id, t.id, meta.ip, ok]);

    if (!ok) {
      const remaining = config.session.verifyMaxAttempts - (fails.n + 1);
      await audit(q, { practiceId: t.practice_id, actorType: 'patient', sessionId: t.session_id, ip: meta.ip, userAgent: meta.userAgent,
        action: 'patient.verify_failed', resourceType: 'session_token', resourceId: t.id, metadata: { remaining } });
      if (remaining <= 0) {
        await q(`update clinical.session_tokens set locked_at = now() where id = $1`, [t.id]);
        await audit(q, { practiceId: t.practice_id, actorType: 'system', sessionId: t.session_id, action: 'patient.verify_locked',
          resourceType: 'session_token', resourceId: t.id });
        await notify(q, t.practice_id, { type: 'verification_locked', audience: 'all', sessionId: t.session_id });
        return { ok: false, locked: true, remaining: 0 };
      }
      return { ok: false, locked: false, remaining };
    }

    const deviceSecret = randomToken(32);
    await q(`update clinical.session_tokens set status = 'used', device_hash = $2, last_used_at = now() where id = $1`,
      [t.id, hmac(deviceSecret, 'device')]);
    const s = await q.one(`select status from clinical.intake_sessions where id = $1 for update`, [t.session_id]);
    if (s.status === 'link_sent') {
      await q(`update clinical.intake_sessions set status = 'started', started_at = now(), last_activity_at = now(),
                 version = version + 1 where id = $1`, [t.session_id]);
      // Q1 is fixed (§8.2 rule 2) and presented right after verification.
      await q(`insert into clinical.intake_questions (practice_id, session_id, question_number, text, type, source)
               values ($1,$2,1,$3,'free_text','fixed') on conflict (session_id, question_number) do nothing`,
      [t.practice_id, t.session_id, INITIAL_QUESTION]);
    }
    // Billing: this patient counts as active in the practice's current billing cycle.
    await recordUsage(q, t.practice_id, p.patient_id, t.session_id);
    await audit(q, { practiceId: t.practice_id, actorType: 'patient', sessionId: t.session_id, ip: meta.ip, userAgent: meta.userAgent,
      action: 'patient.verified', resourceType: 'session_token', resourceId: t.id });
    await notify(q, t.practice_id, { type: 'session_updated', audience: 'all', sessionId: t.session_id });
    return { ok: true, deviceSecret, expiresAt: t.expires_at };
  });
}

/** Authenticate a patient request by the device-bound session cookie. */
export async function patientContext(deviceSecret) {
  if (typeof deviceSecret !== 'string' || deviceSecret.length < 30) return null;
  const t = await sys((q) => q.one(`select id, session_id, practice_id, status, expires_at from clinical.session_tokens
                                     where device_hash = $1`, [hmac(deviceSecret, 'device')]));
  if (!t) return null;
  return { tokenId: t.id, sessionId: t.session_id, practiceId: t.practice_id, tokenStatus: t.status, expiresAt: t.expires_at };
}

const TERMINAL_VIEW = {
  completed: 'completed',
  stopped_patient_called_in: 'called_in',
  stopped_emergency: 'emergency',
  stopped_by_patient: 'ended',
  expired: 'expired',
  cancelled: 'cancelled',
};

function questionView(q) {
  return { id: q.id, number: q.question_number, text: q.text, type: q.type, options: q.options || [],
    multiSelect: q.type === 'multiple_choice' && q.multi_select === true,
    allowOtherText: q.allow_other_text, otherTextRequired: q.other_text_required, isInitial: q.question_number === 1 };
}

const generating = new Map();

/** Current patient-facing state. Ensures a pending question exists while active. */
export async function getState(pc, { generate = true } = {}) {
  if (pc.tokenStatus === 'revoked') {
    // Reissued or staff-terminated: show the terminal message if terminal, else ask for the new link.
    const s = await tenant(pc.practiceId, (q) => q.one(`select status from clinical.intake_sessions where id = $1`, [pc.sessionId]));
    if (!s || !TERMINAL.has(s.status)) return { status: 'reissued' };
  }
  if (new Date(pc.expiresAt) < new Date()) await expireSession(pc.practiceId, pc.sessionId).catch(() => {});

  const view = await tenant(pc.practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1`, [pc.sessionId]);
    const brand = await practiceBranding(q, pc.practiceId);
    const qs = await q(`select * from clinical.intake_questions where session_id = $1 order by question_number`, [pc.sessionId]);
    const rs = await q(`select question_id, response_value, additional_text, declined, selected_options from clinical.intake_responses
                        where session_id = $1 and is_current`, [pc.sessionId]);
    const byQ = new Map(rs.map((r) => [r.question_id, r]));
    const answered = qs.filter((x) => byQ.has(x.id)).map((x) => {
      const r = byQ.get(x.id);
      return { ...questionView(x), answer: { value: r.response_value, values: r.selected_options || null,
        additionalText: r.additional_text, declined: r.declined } };
    });
    const pending = qs.find((x) => !byQ.has(x.id));
    const base = { practice: { name: brand.name, logoUrl: brand.logo_url }, maxQuestions: config.session.maxQuestions,
      questionsAnswered: s.questions_answered };
    if (TERMINAL.has(s.status)) {
      const out = { ...base, status: TERMINAL_VIEW[s.status] };
      if (s.status === 'stopped_emergency') {
        const a = await q.one(`select instruction_code from clinical.safety_alerts where session_id = $1 order by created_at limit 1`, [pc.sessionId]);
        const ins = instructionFor(a?.instruction_code);
        out.instruction = { title: ins.title, text: ins.text, severity: ins.severity };
      }
      return out;
    }
    const warn = await q(`select id, instruction_code from clinical.safety_alerts where session_id = $1 order by created_at`, [pc.sessionId]);
    if (warn.length) {
      base.warnings = warn.map((w) => { const ins = instructionFor(w.instruction_code); return { id: w.id, text: ins.short || ins.text }; });
    }
    if (s.needs_staff_help && !pending) return { ...base, status: 'help', answered };
    if (pending) return { ...base, status: 'question', question: questionView(pending), answered };
    return { ...base, status: 'thinking', answered, needsGeneration: true };
  });

  if (view.needsGeneration) {
    delete view.needsGeneration;
    if (!generate) return view;
    if (!generating.has(pc.sessionId)) {
      const p = generateNext(pc.practiceId, pc.sessionId)
        .catch((e) => log.error('generate_failed', { session_id: pc.sessionId, message: String(e.message).slice(0, 200) }))
        .finally(() => generating.delete(pc.sessionId));
      generating.set(pc.sessionId, p);
    }
    let timer;
    await Promise.race([generating.get(pc.sessionId), new Promise((r) => { timer = setTimeout(r, 12000); })]);
    clearTimeout(timer);
    return getState(pc, { generate: false });
  }
  return view;
}

function validateAnswer(question, input) {
  const declined = input.declined === true;
  const additional = input.additionalText == null || input.additionalText === '' ? null : String(input.additionalText).trim();
  if (additional && additional.length > 500) throw badRequest('validation_error', 'Extra details must be 500 characters or fewer.');
  if (declined) return { value: PREFER_NOT, additional: null, declined: true };
  if (question.question_number === 1) {
    const v = String(input.value ?? '').trim();
    if (v.length < 2 || v.length > 1000) throw badRequest('validation_error', 'Please type between 2 and 1,000 characters.');
    return { value: v, additional: null, declined: false };
  }
  if (question.type === 'details') return validateDetails(question, input);
  if (question.type === 'free_text') {
    const v = String(input.value ?? '').trim();
    if (v.length < 1 || v.length > 1000) throw badRequest('validation_error', 'Please type an answer (up to 1,000 characters).');
    return { value: v, additional: null, declined: false };
  }
  if (question.multi_select) return validateMulti(question, input, additional);
  const v = String(input.value ?? '');
  if (!(question.options || []).includes(v)) throw badRequest('validation_error', 'Please choose one of the options.');
  if (/^other$/i.test(v) && question.other_text_required && !additional) {
    throw badRequest('other_text_required', 'Please describe your answer for "Other".');
  }
  if (additional && !question.allow_other_text && !/^other$/i.test(v)) {
    return { value: v, additional: null, declined: false };
  }
  return { value: v, additional, declined: false };
}

/** Fixed details screen: one listed choice for every part ("Not sure" is always offered). */
function validateDetails(question, input) {
  const given = input.parts && typeof input.parts === 'object' ? input.parts : {};
  const parts = {};
  const text = [];
  for (const p of question.options || []) {
    const v = given[p.key] == null ? '' : String(given[p.key]);
    if (!v) throw badRequest('validation_error', `Please answer "${p.label}" (or choose "Not sure").`);
    if (!p.options.includes(v)) throw badRequest('validation_error', 'Please choose from the listed options.');
    parts[p.key] = v;
    text.push(`${p.short}: ${v}`);
  }
  return { value: text.join('; '), values: parts, additional: null, declined: false };
}

/** "Choose all that apply": one or more listed options; exclusive ones ("None of these") stand alone. */
function validateMulti(question, input, additional) {
  const raw = Array.isArray(input.values) ? input.values : (input.value != null && input.value !== '' ? [input.value] : []);
  const picked = [...new Set(raw.map((x) => String(x)))];
  const options = question.options || [];
  if (!picked.length) throw badRequest('validation_error', 'Please choose at least one option.');
  if (picked.some((x) => !options.includes(x))) throw badRequest('validation_error', 'Please choose from the listed options.');
  const exclusive = picked.filter((x) => EXCLUSIVE_OPTION.test(x));
  if (exclusive.length && picked.length > 1) {
    throw badRequest('validation_error', `"${exclusive[0]}" cannot be combined with other choices.`);
  }
  // Keep the order the options were shown in.
  const values = options.filter((o) => picked.includes(o));
  const hasOther = values.some((x) => /^other$/i.test(x));
  if (hasOther && question.other_text_required && !additional) {
    throw badRequest('other_text_required', 'Please describe your answer for "Other".');
  }
  const keepText = additional && (question.allow_other_text || hasOther);
  return { value: values.join('; '), values, additional: keepText ? additional : null, declined: false };
}

/** Submit (or revise) an answer. Idempotent by key (§7.1, §16.5). */
export async function submitAnswer(pc, input, meta) {
  if (pc.tokenStatus !== 'used') return getState(pc);
  const key = String(input.idempotencyKey || '');
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw badRequest('validation_error', 'Missing submission key.');

  const outcome = await tenant(pc.practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [pc.sessionId]);
    if (await q.one(`select 1 from clinical.intake_responses where session_id = $1 and idempotency_key = $2`, [pc.sessionId, key])) {
      return { kind: 'duplicate' };
    }
    if (TERMINAL.has(s.status) || !['started', 'in_progress'].includes(s.status)) return { kind: 'terminal' };
    const question = await q.one(`select * from clinical.intake_questions where id = $1 and session_id = $2`, [input.questionId, pc.sessionId]);
    if (!question) throw badRequest('validation_error', 'Unknown question.');
    const ans = validateAnswer(question, input);
    const current = await q.one(`select id, revision from clinical.intake_responses where question_id = $1 and is_current`, [question.id]);
    const maxQ = await q.one(`select max(question_number) as m from clinical.intake_questions where session_id = $1`, [pc.sessionId]);
    const isLatest = question.question_number === maxQ.m;
    if (current && (isLatest && input.revise !== true)) return { kind: 'duplicate' }; // first submission wins

    if (current) await q(`update clinical.intake_responses set is_current = false where id = $1`, [current.id]);
    const resp = await q.one(`insert into clinical.intake_responses (practice_id, session_id, question_id, response_value, additional_text,
                                declined, revision, supersedes_id, idempotency_key, selected_options)
                              values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [pc.practiceId, pc.sessionId, question.id, ans.value, ans.additional, ans.declined, current ? current.revision + 1 : 1,
      current?.id || null, key, ans.values ? JSON.stringify(ans.values) : null]);
    const count = await q.one(`select count(distinct question_id)::int as n from clinical.intake_responses where session_id = $1 and is_current`, [pc.sessionId]);
    const newStatus = s.status === 'started' ? 'in_progress' : s.status;
    await q(`update clinical.intake_sessions set status = $2, questions_answered = $3, last_activity_at = now(), version = version + 1
             where id = $1`, [pc.sessionId, newStatus, count.n]);
    await audit(q, { practiceId: pc.practiceId, actorType: 'patient', sessionId: pc.sessionId, ip: meta.ip, userAgent: meta.userAgent,
      action: current ? 'response.revise' : 'response.submit', resourceType: 'intake_response', resourceId: resp.id,
      metadata: { question_number: question.question_number, revision: current ? current.revision + 1 : 1 } });

    // Link expired mid-answer: answer is saved, then the session expires (§6.4).
    if (new Date(pc.expiresAt) < new Date() || (s.expires_at && new Date(s.expires_at) < new Date())) {
      return { kind: 'expired_after_save' };
    }

    // Deterministic safety rules on all current answers (§8.8) — before any AI call.
    const items = (await q(`select r.id, r.response_value, r.additional_text, r.declined, qq.text, qq.type
                            from clinical.intake_responses r join clinical.intake_questions qq on qq.id = r.question_id
                            where r.session_id = $1 and r.is_current order by qq.question_number`, [pc.sessionId]))
      .map((r) => ({ responseId: r.id, text: responseText({ questionText: r.text, questionType: r.type, value: r.response_value,
        additionalText: r.additional_text, declined: r.declined }) }));
    const hits = evaluateAll(items);
    const hit = hits.find(stopsIntake);
    if (hit) {
      const alert = await q.one(`insert into clinical.safety_alerts (practice_id, session_id, alert_type, severity, instruction_code, rule_id,
                                   rule_version, triggering_response_id)
                                 values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [pc.practiceId, pc.sessionId, alertTypeFor(hit.category), hit.severity, hit.code, hit.ruleId, hit.ruleVersion, hit.responseId]);
      await terminateInTx(q, pc.practiceId, pc.sessionId, 'emergency', { id: 'system', role: 'system' });
      await audit(q, { practiceId: pc.practiceId, actorType: 'system', actorId: 'safety_engine', sessionId: pc.sessionId,
        action: 'safety.alert_triggered', resourceType: 'safety_alert', resourceId: alert.id,
        metadata: { rule_id: hit.ruleId, rule_version: hit.ruleVersion, instruction_code: hit.code, severity: hit.severity } });
      await notify(q, pc.practiceId, { type: 'safety_alert', audience: 'clinical', sessionId: pc.sessionId,
        extra: { severity: hit.severity, alert_id: alert.id } });
      return { kind: 'emergency' };
    }
    // Urgent (not life-threatening) signs: alert staff once per rule, warn the patient, keep going.
    if (hits.length) {
      const known = new Set((await q(`select rule_id from clinical.safety_alerts where session_id = $1`, [pc.sessionId])).map((r) => r.rule_id));
      for (const w of hits) {
        if (known.has(w.ruleId)) continue;
        known.add(w.ruleId);
        const alert = await q.one(`insert into clinical.safety_alerts (practice_id, session_id, alert_type, severity, instruction_code, rule_id,
                                     rule_version, triggering_response_id)
                                   values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [pc.practiceId, pc.sessionId, alertTypeFor(w.category), w.severity, w.code, w.ruleId, w.ruleVersion, w.responseId]);
        await audit(q, { practiceId: pc.practiceId, actorType: 'system', actorId: 'safety_engine', sessionId: pc.sessionId,
          action: 'safety.warning_triggered', resourceType: 'safety_alert', resourceId: alert.id,
          metadata: { rule_id: w.ruleId, rule_version: w.ruleVersion, instruction_code: w.code, severity: w.severity, intake_continues: true } });
        await notify(q, pc.practiceId, { type: 'safety_alert', audience: 'clinical', sessionId: pc.sessionId,
          extra: { severity: w.severity, alert_id: alert.id, intake_continues: true } });
      }
    }
    if (count.n >= config.session.maxQuestions) {
      await q(`update clinical.intake_sessions set status = 'completed', completion_reason = 'question_limit_reached',
                 completed_at = now(), summary_status = 'pending', version = version + 1 where id = $1`, [pc.sessionId]);
      await q(`update clinical.session_tokens set status = 'expired' where session_id = $1 and status = 'used'`, [pc.sessionId]);
      await audit(q, { practiceId: pc.practiceId, actorType: 'system', sessionId: pc.sessionId, action: 'session.complete',
        resourceType: 'intake_session', resourceId: pc.sessionId, metadata: { completion_reason: 'question_limit_reached' } });
      await notify(q, pc.practiceId, { type: 'session_completed', audience: 'all', sessionId: pc.sessionId });
      return { kind: 'completed' };
    }
    return { kind: 'next' };
  });

  if (outcome.kind === 'terminal') {
    const st = await getState(pc);
    return { ...st, rejected: true, message: 'This questionnaire has ended. Your earlier answers were saved.' };
  }
  if (outcome.kind === 'expired_after_save') await expireSession(pc.practiceId, pc.sessionId);
  if (outcome.kind === 'emergency' || outcome.kind === 'completed') scheduleSummary(pc.practiceId, pc.sessionId);
  return getState(pc);
}

/**
 * Generate and persist the next question (or completion). AI calls happen
 * outside any DB transaction; a late result is discarded via the session
 * version (§9.4, §16.5).
 */
export async function generateNext(practiceId, sessionId) {
  const prep = await tenant(practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1`, [sessionId]);
    if (!s || !['started', 'in_progress'].includes(s.status)) return null;
    const pending = await q.one(`select 1 from clinical.intake_questions qq where qq.session_id = $1
                                 and not exists (select 1 from clinical.intake_responses r where r.question_id = qq.id and r.is_current)`, [sessionId]);
    if (pending || s.questions_answered < 1) return null;
    const { history, deidCtx } = await loadHistory(q, sessionId);
    const rawLatest = await q.one(`select r.response_value, r.additional_text from clinical.intake_responses r
                                   where r.session_id = $1 and r.is_current order by r.submitted_at desc limit 1`, [sessionId]);
    const flagged = await q(`select distinct rule_id from clinical.safety_alerts where session_id = $1 and rule_id is not null`, [sessionId]);
    return { version: s.version, questionsAnswered: s.questions_answered, history, deidCtx, redactionFlag: s.redaction_flag,
      warnings: flagged.map((r) => r.rule_id),
      injection: detectInjection(`${rawLatest?.response_value || ''} ${rawLatest?.additional_text || ''}`) };
  });
  if (!prep) return;

  // De-identify outside the transaction; the AI never sees raw answers.
  const ready = await prepareForAi(prep.history, prep.deidCtx);
  const { decision, interactions, incidents } = await decideNext({
    sessionRef: `S-${sessionId.slice(0, 8)}`, questionsAnswered: prep.questionsAnswered, history: ready.history,
    injectionDetected: prep.injection, aiBlocked: ready.blocked || null, warnings: prep.warnings,
  });

  let scheduleSum = false;
  await tenant(practiceId, async (q) => {
    await persistInteractions(q, practiceId, sessionId, interactions);
    if (ready.redactions > 0 && !prep.redactionFlag) await q(`update clinical.intake_sessions set redaction_flag = true where id = $1`, [sessionId]);
    for (const inc of incidents) {
      await q(`insert into core.ops_incidents (practice_id, kind, detail) values ($1,$2,$3)`,
        [practiceId, inc.kind, JSON.stringify({ ...inc.detail, session_ref: sessionId.slice(0, 8) })]);
      log.warn('ai_incident', { kind: inc.kind, session_ref: sessionId.slice(0, 8) });
    }
    const s = await q.one(`select * from clinical.intake_sessions where id = $1 for update`, [sessionId]);
    if (s.version !== prep.version || !['started', 'in_progress'].includes(s.status)) {
      log.info('late_ai_response_discarded', { session_ref: sessionId.slice(0, 8) });
      await audit(q, { practiceId, actorType: 'ai', sessionId, action: 'ai.late_response_discarded', resourceType: 'intake_session', resourceId: sessionId });
      return;
    }
    const model = interactions.at(-1)?.model || null;
    if (decision.aiConcern && !s.ai_concern_flag) {
      await q(`update clinical.intake_sessions set ai_concern_flag = true where id = $1`, [sessionId]);
      await notify(q, practiceId, { type: 'ai_concern_flag', audience: 'clinical', sessionId });
    }
    if (decision.action === 'ask') {
      const n = s.questions_answered + 1;
      if (n > config.session.maxQuestions) return;
      const qq = decision.question;
      await q(`insert into clinical.intake_questions (practice_id, session_id, question_number, text, type, options, allow_other_text,
                 other_text_required, category, ai_generated, source, prompt_version, multi_select)
               values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) on conflict (session_id, question_number) do nothing`,
      [practiceId, sessionId, n, qq.text, qq.type, JSON.stringify(qq.options || []), !!qq.allow_other_text, !!qq.other_text_required,
        qq.category, decision.source === 'ai', decision.source, config.ai.promptVersion, qq.type === 'multiple_choice' && qq.multi_select === true]);
      await q(`update clinical.intake_sessions set version = version + 1, ai_model = coalesce(ai_model, $2), prompt_version = $3,
                 needs_staff_help = false where id = $1`, [sessionId, model, config.ai.promptVersion]);
      if (decision.source === 'fallback') {
        await notify(q, practiceId, { type: 'ai_fallback_used', audience: 'admin', sessionId });
      }
    } else if (decision.action === 'complete') {
      await q(`update clinical.intake_sessions set status = 'completed', completion_reason = $2, completed_at = now(),
                 summary_status = 'pending', version = version + 1, ai_model = coalesce(ai_model, $3) where id = $1`,
      [sessionId, decision.reason, model]);
      await q(`update clinical.session_tokens set status = 'expired' where session_id = $1 and status = 'used'`, [sessionId]);
      await audit(q, { practiceId, actorType: 'ai', actorId: model, sessionId, action: 'session.complete', resourceType: 'intake_session',
        resourceId: sessionId, metadata: { completion_reason: decision.reason } });
      await notify(q, practiceId, { type: 'session_completed', audience: 'all', sessionId });
      scheduleSum = true;
    } else {
      await q(`update clinical.intake_sessions set needs_staff_help = true, version = version + 1 where id = $1`, [sessionId]);
      await notify(q, practiceId, { type: 'patient_needs_help', audience: 'all', sessionId });
    }
  });
  if (scheduleSum) scheduleSummary(practiceId, sessionId);
}

/** Patient voluntarily ends the questionnaire (§7.5). */
export async function endByPatient(pc, meta) {
  const r = await tenant(pc.practiceId, async (q) => {
    const res = await terminateInTx(q, pc.practiceId, pc.sessionId, 'patient_ended', { id: 'patient', role: 'patient' });
    if (res.changed) {
      await audit(q, { practiceId: pc.practiceId, actorType: 'patient', sessionId: pc.sessionId, ip: meta.ip, userAgent: meta.userAgent,
        action: 'session.patient_ended', resourceType: 'intake_session', resourceId: pc.sessionId });
      await notify(q, pc.practiceId, { type: 'patient_ended', audience: 'all', sessionId: pc.sessionId });
    }
    return res;
  });
  if (r.changed && r.session.questions_answered > 0) scheduleSummary(pc.practiceId, pc.sessionId);
  return getState(pc);
}

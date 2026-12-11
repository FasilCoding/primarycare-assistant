// Clinical dashboard API — nurses and physicians only (§13). Every clinical
// read is audit-logged (§3.2, §14.8). Re-identification happens here, in the
// application layer, for authorized clinical users (§14.1).
import { composeNarrative } from '../ai/summary.js';
import express from 'express';
import { tenant } from '../db/index.js';
import { audit, actorFrom } from '../lib/audit.js';
import { badRequest, notFound, conflict, uuidParam, str } from '../lib/http.js';
import { maskPhone } from '../lib/phone.js';
import { requireStaff, requireRole, CLINICAL_ROLES } from '../auth/index.js';
import { TERMINAL } from '../services/sessions.js';
import { runSummary } from '../services/summaries.js';
import { notify } from '../services/notifications.js';
import { instructionFor } from '../safety/engine.js';

const router = express.Router();
router.use(requireStaff(), requireRole(...CLINICAL_ROLES));

const auditRead = (q, req, action, sessionId, metadata = {}) =>
  audit(q, { ...actorFrom(req), sessionId, action, resourceType: 'intake_session', resourceId: sessionId, metadata });

router.get('/sessions', async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const review = typeof req.query.review === 'string' ? req.query.review : '';
  const reviewer = typeof req.query.reviewer === 'string' ? req.query.reviewer.trim().slice(0, 100) : '';
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : null;
  const today = req.query.today === '1' || req.query.today === 'true';
  const rows = await tenant(req.staff.practiceId, async (q) => {
    const r = await q(`
      select s.id, s.status, s.questions_answered, s.created_at, s.completed_at, s.completion_reason, s.termination_reason,
             s.summary_status, s.ai_concern_flag, s.needs_staff_help, s.patient_called_in_at,
             p.name as patient_name,
             cs.version as summary_version, cs.is_partial, cs.review_status, cs.reviewed_by_name, cs.reviewed_at, cs.is_fallback,
             (select count(*) from clinical.safety_alerts a where a.session_id = s.id and a.status = 'active')::int as alerts_active,
             (select count(*) from clinical.safety_alerts a where a.session_id = s.id and a.status = 'acknowledged')::int as alerts_ack
      from clinical.intake_sessions s
      join identity.session_identity_links l on l.session_id = s.id
      join identity.patients p on p.id = l.patient_id
      join core.practices pr on pr.id = s.practice_id
      left join lateral (select * from clinical.clinical_summaries c where c.session_id = s.id order by version desc limit 1) cs on true
      where ($1 = '' or s.status = $1 or ($1 = 'active' and s.status in ('link_sent','started','in_progress')))
        and ($2 = '' or p.name ilike '%' || $2 || '%')
        and ($3 = '' or cs.review_status = $3)
        and ($4 = '' or cs.reviewed_by_name ilike '%' || $4 || '%')
        -- Dates are calendar days in the practice's own timezone.
        and ($5::date is null or (s.created_at at time zone pr.timezone)::date >= $5::date)
        and ($6::date is null or (s.created_at at time zone pr.timezone)::date <= $6::date)
        and (not $7::boolean or (s.created_at at time zone pr.timezone)::date = (now() at time zone pr.timezone)::date)
      order by (select count(*) from clinical.safety_alerts a where a.session_id = s.id and a.status = 'active') desc, s.created_at desc
      limit 200`, [status, search, review, reviewer, from, to, today]);
    await audit(q, { ...actorFrom(req), action: 'clinical.list_read', resourceType: 'intake_session',
      metadata: { count: r.length, filters: { status, review, has_search: !!search } } });
    return r;
  });
  res.json(rows.map((r) => ({
    id: r.id, ref: r.id.slice(0, 8), patientName: r.patient_name, status: r.status, questionsAnswered: r.questions_answered,
    createdAt: r.created_at, endedAt: r.completed_at, completionReason: r.completion_reason, terminationReason: r.termination_reason,
    summaryStatus: r.summary_status, summaryVersion: r.summary_version, partial: r.is_partial, fallbackSummary: r.is_fallback,
    reviewStatus: r.review_status, reviewedBy: r.reviewed_by_name, reviewedAt: r.reviewed_at,
    alertsActive: r.alerts_active, alertsAcknowledged: r.alerts_ack, aiConcern: r.ai_concern_flag, needsHelp: r.needs_staff_help,
    calledInAt: r.patient_called_in_at,
  })));
});

async function loadDetail(q, sessionId) {
  const s = await q.one(`select * from clinical.intake_sessions where id = $1`, [sessionId]);
  if (!s) throw notFound();
  const ident = await q.one(`select p.name, p.phone_last4 from identity.session_identity_links l join identity.patients p on p.id = l.patient_id
                             where l.session_id = $1`, [sessionId]);
  const summaries = await q(`select id, version, summary_json, is_partial, is_fallback, review_status, reviewed_by_name, reviewed_at,
                                    generated_at, ai_model, prompt_version from clinical.clinical_summaries
                             where session_id = $1 order by version desc`, [sessionId]);
  const questions = await q(`select id, question_number, text, type, options, category, source, created_at, multi_select
                             from clinical.intake_questions where session_id = $1 order by question_number`, [sessionId]);
  const responses = await q(`select id, question_id, response_value, additional_text, declined, revision, is_current, submitted_at
                             from clinical.intake_responses where session_id = $1 order by submitted_at`, [sessionId]);
  const alerts = await q(`select * from clinical.safety_alerts where session_id = $1 order by created_at`, [sessionId]);
  const notes = await q(`select id, author_name, note, note_type, supersedes_id, is_current, created_at
                         from clinical.physician_notes where session_id = $1 order by created_at`, [sessionId]);
  const practice = await q.one(`select coalesce(st.display_name, p.name) as name from core.practices p
                                join core.practice_settings st on st.practice_id = p.id where p.id = $1`, [s.practice_id]);
  return { s, ident, summaries, questions, responses, alerts, notes, practice };
}

function shapeDetail(d) {
  const { s } = d;
  return {
    id: s.id, ref: s.id.slice(0, 8), practiceName: d.practice?.name,
    patient: { name: d.ident?.name, maskedPhone: d.ident ? maskPhone(d.ident.phone_last4) : null },
    status: s.status, completionReason: s.completion_reason, terminationReason: s.termination_reason,
    questionsAnswered: s.questions_answered, maximumQuestions: s.maximum_questions, createdAt: s.created_at, startedAt: s.started_at,
    endedAt: s.completed_at, terminatedByRole: s.terminated_by_role, calledIn: s.patient_called_in_at
      ? { at: s.patient_called_in_at, role: s.patient_called_in_role } : null,
    aiModel: s.ai_model, promptVersion: s.prompt_version, safetyRuleVersion: s.safety_rule_version,
    flags: { redaction: s.redaction_flag, aiConcern: s.ai_concern_flag, needsHelp: s.needs_staff_help, legalHold: s.legal_hold },
    summaryStatus: s.summary_status,
    summary: d.summaries[0] ? shapeSummary(d.summaries[0]) : null,
    summaryVersions: d.summaries.map((x) => ({ version: x.version, reviewStatus: x.review_status, reviewedBy: x.reviewed_by_name,
      reviewedAt: x.reviewed_at, generatedAt: x.generated_at, partial: x.is_partial, fallback: x.is_fallback })),
    questionHistory: d.questions.map((qq) => ({
      number: qq.question_number, text: qq.text, type: qq.type, options: qq.options, category: qq.category, source: qq.source,
      multiSelect: qq.multi_select === true,
      answers: d.responses.filter((r) => r.question_id === qq.id).map((r) => ({ id: r.id, value: r.response_value,
        additionalText: r.additional_text, declined: r.declined, revision: r.revision, current: r.is_current, submittedAt: r.submitted_at })),
    })),
    alerts: d.alerts.map((a) => ({ id: a.id, type: a.alert_type, severity: a.severity, instructionCode: a.instruction_code,
      instructionShown: instructionFor(a.instruction_code).text, ruleId: a.rule_id, ruleVersion: a.rule_version,
      triggeringResponseId: a.triggering_response_id, status: a.status, createdAt: a.created_at,
      acknowledgedBy: a.acknowledged_by_name, acknowledgedAt: a.acknowledged_at, resolvedBy: a.resolved_by_name,
      resolvedAt: a.resolved_at, resolutionCategory: a.resolution_category, resolutionNote: a.resolution_note,
      escalationCount: a.escalation_count })),
    notes: d.notes.map((n) => ({ id: n.id, author: n.author_name, note: n.note, type: n.note_type, supersedesId: n.supersedes_id,
      current: n.is_current, createdAt: n.created_at })),
  };
}

function shapeSummary(x) {
  return { version: x.version, partial: x.is_partial, fallback: x.is_fallback, reviewStatus: x.review_status,
    reviewedBy: x.reviewed_by_name, reviewedAt: x.reviewed_at, generatedAt: x.generated_at, aiModel: x.ai_model,
    promptVersion: x.prompt_version, content: withNarrative(x.summary_json) };
}

router.get('/sessions/:id', async (req, res) => {
  const id = uuidParam(req.params.id);
  const d = await tenant(req.staff.practiceId, async (q) => {
    const det = await loadDetail(q, id);
    await auditRead(q, req, 'clinical.read', id);
    return det;
  });
  res.json(shapeDetail(d));
});

router.get('/sessions/:id/summary/:version', async (req, res) => {
  const id = uuidParam(req.params.id);
  const v = Number.parseInt(req.params.version, 10);
  const row = await tenant(req.staff.practiceId, async (q) => {
    const r = await q.one(`select * from clinical.clinical_summaries where session_id = $1 and version = $2`, [id, v]);
    if (!r) throw notFound();
    await auditRead(q, req, 'clinical.summary_version_read', id, { version: v });
    return r;
  });
  res.json(shapeSummary(row));
});

// Physician notes: append-only; an edit creates a new note that supersedes the old (§13.5).
router.post('/sessions/:id/notes', async (req, res) => {
  const id = uuidParam(req.params.id);
  const note = str(req.body?.note, { min: 1, max: 5000, field: 'Note' });
  const type = ['general', 'follow_up', 'alert_follow_up'].includes(req.body?.type) ? req.body.type : 'general';
  const supersedes = req.body?.supersedesId ? uuidParam(req.body.supersedesId) : null;
  const row = await tenant(req.staff.practiceId, async (q) => {
    if (!(await q.one(`select 1 from clinical.intake_sessions where id = $1`, [id]))) throw notFound();
    if (supersedes) {
      const old = await q.one(`select author_id, is_current from clinical.physician_notes where id = $1 and session_id = $2`, [supersedes, id]);
      if (!old || !old.is_current) throw conflict('note_not_current', 'Only the current version of a note can be edited.');
      if (old.author_id !== req.staff.userId) throw badRequest('not_author', 'You can only edit your own notes.');
      await q(`update clinical.physician_notes set is_current = false where id = $1`, [supersedes]);
    }
    const r = await q.one(`insert into clinical.physician_notes (practice_id, session_id, author_id, author_name, note, note_type, supersedes_id)
                           values ($1,$2,$3,$4,$5,$6,$7) returning id, created_at`,
    [req.staff.practiceId, id, req.staff.userId, req.staff.name, note, type, supersedes]);
    await audit(q, { ...actorFrom(req), sessionId: id, action: supersedes ? 'note.edit' : 'note.create', resourceType: 'physician_note',
      resourceId: r.id, metadata: { supersedes } });
    return r;
  });
  res.status(201).json(row);
});

router.post('/sessions/:id/review', async (req, res) => {
  const id = uuidParam(req.params.id);
  const status = req.body?.status;
  if (!['reviewed', 'follow_up_required'].includes(status)) throw badRequest('validation_error', 'Invalid review status.');
  const version = Number.parseInt(req.body?.version, 10);
  const row = await tenant(req.staff.practiceId, async (q) => {
    const latest = await q.one(`select id, version, review_status from clinical.clinical_summaries where session_id = $1
                                order by version desc limit 1 for update`, [id]);
    if (!latest) throw notFound('No summary to review yet.');
    if (latest.version !== version) throw conflict('stale_version', 'A newer summary version exists. Reload and review it.');
    if (latest.review_status === 'reviewed') throw conflict('immutable', 'This version is already reviewed and cannot change. Regenerate to create a new version.');
    const r = await q.one(`update clinical.clinical_summaries set review_status = $2, reviewed_by = $3, reviewed_by_name = $4, reviewed_at = now()
                           where id = $1 returning version, review_status, reviewed_by_name, reviewed_at`,
    [latest.id, status, req.staff.userId, req.staff.name]);
    await audit(q, { ...actorFrom(req), sessionId: id, action: 'summary.review', resourceType: 'clinical_summary', resourceId: latest.id,
      metadata: { status, version } });
    return r;
  });
  res.json(row);
});

router.post('/sessions/:id/regenerate', async (req, res) => {
  const id = uuidParam(req.params.id);
  const s = await tenant(req.staff.practiceId, (q) => q.one(`select status, questions_answered from clinical.intake_sessions where id = $1`, [id]));
  if (!s) throw notFound();
  if (!TERMINAL.has(s.status) || s.questions_answered < 1) throw conflict('not_terminal', 'Summaries can be regenerated only after the intake ends.');
  const row = await runSummary(req.staff.practiceId, id, { regenerate: true, actor: req.staff });
  res.json({ version: row?.version });
});

// ── Alerts (§10.4) ──
router.get('/alerts', async (req, res) => {
  const rows = await tenant(req.staff.practiceId, async (q) => {
    const r = await q(`select a.id, a.session_id, a.alert_type, a.severity, a.status, a.created_at, a.acknowledged_at, a.acknowledged_by_name,
                              a.escalation_count, p.name as patient_name
                       from clinical.safety_alerts a
                       join identity.session_identity_links l on l.session_id = a.session_id
                       join identity.patients p on p.id = l.patient_id
                       where a.status <> 'resolved' order by a.created_at`);
    await audit(q, { ...actorFrom(req), action: 'clinical.alerts_read', resourceType: 'safety_alert', metadata: { count: r.length } });
    return r;
  });
  res.json(rows.map((a) => ({ id: a.id, sessionId: a.session_id, ref: a.session_id.slice(0, 8), type: a.alert_type, severity: a.severity,
    status: a.status, createdAt: a.created_at, acknowledgedAt: a.acknowledged_at, acknowledgedBy: a.acknowledged_by_name,
    escalationCount: a.escalation_count, patientName: a.patient_name })));
});

router.post('/alerts/:id/acknowledge', async (req, res) => {
  const id = uuidParam(req.params.id);
  const out = await tenant(req.staff.practiceId, async (q) => {
    const a = await q.one(`select * from clinical.safety_alerts where id = $1 for update`, [id]);
    if (!a) throw notFound();
    if (a.status !== 'active') return { status: a.status, idempotent: true };
    await q(`update clinical.safety_alerts set status = 'acknowledged', acknowledged_by = $2, acknowledged_by_name = $3, acknowledged_at = now()
             where id = $1`, [id, req.staff.userId, req.staff.name]);
    await audit(q, { ...actorFrom(req), sessionId: a.session_id, action: 'safety.alert_acknowledged', resourceType: 'safety_alert', resourceId: id });
    await notify(q, req.staff.practiceId, { type: 'alert_acknowledged', audience: 'clinical', sessionId: a.session_id });
    return { status: 'acknowledged' };
  });
  res.json(out);
});

router.post('/alerts/:id/resolve', async (req, res) => {
  const id = uuidParam(req.params.id);
  const category = req.body?.category;
  if (!['true_emergency', 'false_positive', 'patient_left', 'other'].includes(category)) throw badRequest('validation_error', 'Choose a resolution category.');
  const note = str(req.body?.note, { min: 3, max: 2000, field: 'Resolution note' });
  const out = await tenant(req.staff.practiceId, async (q) => {
    const a = await q.one(`select * from clinical.safety_alerts where id = $1 for update`, [id]);
    if (!a) throw notFound();
    if (a.status === 'resolved') throw conflict('already_resolved', 'This alert is already resolved.');
    if (a.status !== 'acknowledged') throw conflict('acknowledge_first', 'Acknowledge the alert before resolving it.');
    await q(`update clinical.safety_alerts set status = 'resolved', resolved_by = $2, resolved_by_name = $3, resolved_at = now(),
               resolution_category = $4, resolution_note = $5 where id = $1`, [id, req.staff.userId, req.staff.name, category, note]);
    await audit(q, { ...actorFrom(req), sessionId: a.session_id, action: 'safety.alert_resolved', resourceType: 'safety_alert', resourceId: id,
      metadata: { category } });
    await notify(q, req.staff.practiceId, { type: 'alert_resolved', audience: 'clinical', sessionId: a.session_id });
    return { status: 'resolved' };
  });
  res.json(out);
});

// ── Export / print / copy (§13.6) ──
const DISCLAIMER = 'AI-assisted intake summary for clinician review. Not a diagnosis and not the legal medical record. File in the practice EHR per practice policy.';
/** Summaries made before the narrative existed get one composed from their saved fields when shown. */
function withNarrative(content) {
  if (!content || content.narrative) return content;
  return { ...content, narrative: composeNarrative({ associated_symptoms: [], modifying_factors: [], prior_actions: [], ...content }) };
}

const D2_NOTE = 'Scope: this intake collects only the reason for the visit and its details; medications, allergies and history are collected by the care team.';

function toText(d) {
  const det = shapeDetail(d);
  const sm = det.summary?.content;
  const lines = [];
  lines.push(`${det.practiceName} — Intake Summary (ref ${det.ref})`);
  lines.push(`Patient: ${det.patient.name}`);
  lines.push(`Status: ${det.status}${det.summary?.partial ? ' — PARTIAL HISTORY: intake ended before completion' : ''}`);
  lines.push(`Generated: ${det.summary?.generatedAt ? new Date(det.summary.generatedAt).toLocaleString('en-US') : 'n/a'} (version ${det.summary?.version ?? '-'})`);
  lines.push(`Reviewed: ${det.summary?.reviewedBy ? `${det.summary.reviewedBy} at ${new Date(det.summary.reviewedAt).toLocaleString('en-US')} (${det.summary.reviewStatus})` : 'Not yet reviewed'}`);
  lines.push('');
  if (sm) {
    const f = (label, v) => lines.push(`${label}: ${Array.isArray(v) ? (v.length ? v.join('; ') : 'None reported') : v ?? 'Not collected'}`);
    if (sm.narrative) { lines.push(`Summary: ${sm.narrative}`); lines.push(''); }
    f('Chief complaint', sm.chief_complaint); f('Symptom description', sm.symptom_description); f('Onset', sm.onset);
    f('Duration', sm.duration); f('Severity', sm.severity); f('Location', sm.location); f('Associated symptoms', sm.associated_symptoms);
    f('Better or worse with', sm.modifying_factors || []);
    f('Positive findings', sm.positive_findings); f('Negative findings', sm.negative_findings); f('Relevant history', sm.relevant_history);
    f('Prior actions', sm.prior_actions); f('Functional impact', sm.functional_impact);
    f('Uncertainties', sm.uncertainties); f('Safety screening', sm.safety_screening);
    f('Suggested discussion points (AI-generated suggestions)', sm.suggested_discussion_points);
  }
  if (det.alerts.length) {
    lines.push('');
    lines.push('Safety alerts:');
    for (const a of det.alerts) lines.push(`- ${a.type} (${a.severity}) — ${a.status}${a.resolutionCategory ? `, resolved: ${a.resolutionCategory}` : ''}`);
  }
  const notes = det.notes.filter((n) => n.current);
  if (notes.length) {
    lines.push('');
    lines.push('Clinician notes:');
    for (const n of notes) lines.push(`- ${n.author} (${new Date(n.createdAt).toLocaleString('en-US')}): ${n.note}`);
  }
  lines.push('');
  lines.push(D2_NOTE);
  lines.push(DISCLAIMER);
  return lines.join('\n');
}

function csvCell(v) {
  const s = Array.isArray(v) ? v.join('; ') : v == null ? '' : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

router.get('/sessions/:id/export', async (req, res) => {
  const id = uuidParam(req.params.id);
  const format = ['json', 'csv', 'text'].includes(req.query.format) ? req.query.format : 'text';
  const d = await tenant(req.staff.practiceId, async (q) => {
    const det = await loadDetail(q, id);
    await audit(q, { ...actorFrom(req), sessionId: id, action: 'summary.export', resourceType: 'clinical_summary', metadata: { format } });
    return det;
  });
  const det = shapeDetail(d);
  if (format === 'json') {
    res.set('Content-Disposition', `attachment; filename="intake-${det.ref}.json"`);
    return res.json({ disclaimer: DISCLAIMER, limitation: D2_NOTE, practice: det.practiceName, patient: det.patient.name,
      session: { ref: det.ref, status: det.status, createdAt: det.createdAt, endedAt: det.endedAt },
      summary: det.summary, questionHistory: det.questionHistory, alerts: det.alerts, notes: det.notes.filter((n) => n.current) });
  }
  if (format === 'csv') {
    const sm = det.summary?.content || {};
    const fields = ['narrative', 'chief_complaint', 'symptom_description', 'onset', 'duration', 'severity', 'location', 'associated_symptoms',
      'modifying_factors', 'positive_findings', 'negative_findings', 'relevant_history', 'prior_actions', 'functional_impact',
      'uncertainties', 'safety_screening', 'suggested_discussion_points', 'partial'];
    const header = ['practice', 'patient', 'session_ref', 'status', 'summary_version', 'reviewed_by', 'reviewed_at', ...fields, 'disclaimer'];
    const row = [det.practiceName, det.patient.name, det.ref, det.status, det.summary?.version, det.summary?.reviewedBy, det.summary?.reviewedAt,
      ...fields.map((f) => sm[f]), `${DISCLAIMER} ${D2_NOTE}`];
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="intake-${det.ref}.csv"`);
    return res.send(`${header.join(',')}\n${row.map(csvCell).join(',')}\n`);
  }
  res.type('text/plain').send(toText(d));
});

export default router;

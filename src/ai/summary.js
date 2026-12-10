// Clinical summary generation (§8.9, §13). A separate AI call with a strict
// schema; every field is post-processed by the backend. On failure a
// deterministic template summary is produced so a session with answers is never
// left without a summary.
import { getProvider } from './provider.js';
import { validateAiSummary, validateClinicalSummary, ajvErrors } from './schemas.js';
import { buildSummaryUserMessage, promptVersions } from './prompt.js';
import { bannedLanguage } from './validate.js';
import { sha256 } from '../lib/crypto.js';

export const D2_MISSING = ['Age/sex not collected', 'Medications not collected', 'Allergies not collected'];
export const NOT_COLLECTED = 'Not collected';
export const SAFETY_STANDARD = 'No warning signs identified by the configured screening questions. This does not rule out serious illness.';
export const SAFETY_TRIGGERED = 'Emergency warning sign identified. Approved safety instructions displayed. This summary does not rule out a serious condition.';

const SINGLE = ['chief_complaint', 'symptom_description', 'onset', 'duration', 'severity', 'location', 'functional_impact'];
const LISTS = ['associated_symptoms', 'positive_findings', 'negative_findings', 'relevant_history', 'prior_actions',
  'missing_information', 'uncertainties', 'suggested_discussion_points'];

const STATUS_NOTES = {
  completed: 'Intake completed normally.',
  question_limit_reached: 'Intake ended because the 10-question limit was reached.',
  stopped_patient_called_in: 'History is incomplete because the patient was called into the examination room.',
  stopped_emergency: 'Intake stopped because an emergency warning sign was identified.',
  stopped_by_patient: 'The patient chose to end the questionnaire early.',
  expired: 'The intake link expired before the questionnaire was finished.',
  cancelled: 'Staff cancelled the intake before it was finished.',
};

/**
 * @param ctx {
 *   sessionRef, outcome: key of STATUS_NOTES, partial: boolean, emergency: boolean,
 *   history: [{ n, responseId, question, category, answer, declined }],   // redacted, latest revisions
 *   uncertainties: string[]     // collected from the question engine
 * }
 * @returns { summary, isFallback, model, promptVersion, interactions }
 */
export async function generateSummary(ctx, { attempts = 3 } = {}) {
  const interactions = [];
  if (ctx.aiBlocked) {
    return { summary: templateSummary(ctx), isFallback: true, model: 'deterministic-template', promptVersion: 'template-v1', interactions };
  }
  const refMap = new Map(ctx.history.map((h, i) => [`ans_${i + 1}`, h.responseId]));
  const history = ctx.history.map((h, i) => ({ ...h, answerRef: `ans_${i + 1}` }));
  const provider = getProvider();
  const msg = buildSummaryUserMessage({ sessionRef: ctx.sessionRef, statusNote: STATUS_NOTES[ctx.outcome] || '', history });

  for (let i = 0; i < attempts; i++) {
    const started = Date.now();
    const rec = { kind: 'summary', promptVersion: promptVersions.summary, model: provider.model, inputHash: sha256(msg),
      output: null, validationStatus: 'pending', errors: [], latencyMs: 0, usage: {} };
    interactions.push(rec);
    let res;
    try {
      res = await provider.summarize(msg);
    } catch {
      rec.validationStatus = 'provider_error';
      rec.latencyMs = Date.now() - started;
      continue;
    }
    rec.latencyMs = Date.now() - started;
    rec.output = res.raw;
    rec.usage = res.usage || {};
    rec.model = res.model || provider.model;
    if (res.error) { rec.validationStatus = res.error; continue; }
    let parsed;
    try { parsed = JSON.parse(res.raw); } catch { rec.validationStatus = 'invalid_json'; continue; }
    if (!validateAiSummary(parsed)) { rec.validationStatus = 'schema_invalid'; rec.errors = ajvErrors(validateAiSummary); continue; }
    // Check the model's own text only; backend-controlled safety wording is added by finalize().
    const diag = diagnosisLeak(parsed);
    const summary = finalize(parsed, ctx, refMap);
    if (diag) { rec.validationStatus = 'semantic_invalid'; rec.errors = [`diagnosis/treatment language in ${diag}`]; continue; }
    if (!validateClinicalSummary(summary)) { rec.validationStatus = 'schema_invalid'; rec.errors = ajvErrors(validateClinicalSummary); continue; }
    rec.validationStatus = 'valid';
    return { summary, isFallback: false, model: rec.model, promptVersion: promptVersions.summary, interactions };
  }

  return { summary: templateSummary(ctx), isFallback: true, model: 'deterministic-template', promptVersion: 'template-v1', interactions };
}

function diagnosisLeak(s) {
  for (const f of ['chief_complaint', 'symptom_description', 'suggested_discussion_points', 'uncertainties']) {
    const v = Array.isArray(s[f]) ? s[f].join(' ') : s[f] || '';
    const b = bannedLanguage(v);
    if (b === 'diagnosis' || b === 'treatment') return f;
  }
  return null;
}

/** Apply backend-controlled fields and grounding rules. */
export function finalize(ai, ctx, refMap) {
  const s = {};
  for (const f of SINGLE) {
    const v = typeof ai[f] === 'string' ? ai[f].trim() : '';
    s[f] = v && !/^not (?:collected|provided)$/i.test(v) ? v : NOT_COLLECTED;
  }
  for (const f of LISTS) s[f] = Array.isArray(ai[f]) ? ai[f].map((x) => String(x).trim()).filter(Boolean) : [];

  // D2: always list the structural gaps (§2.4).
  for (const m of D2_MISSING) if (!s.missing_information.some((x) => x.toLowerCase() === m.toLowerCase())) s.missing_information.push(m);
  for (const f of ['onset', 'duration', 'severity', 'location']) {
    if (s[f] === NOT_COLLECTED && !s.missing_information.some((x) => x.toLowerCase().includes(f))) {
      s.missing_information.push(`${f[0].toUpperCase()}${f.slice(1)} not collected`);
    }
  }
  if (ctx.partial) {
    const note = STATUS_NOTES[ctx.outcome];
    if (note && !s.uncertainties.includes(note)) s.uncertainties.unshift(note);
  }
  for (const u of ctx.uncertainties || []) if (u && !s.uncertainties.includes(u)) s.uncertainties.push(u);
  if (ctx.emergency) {
    s.uncertainties.unshift('Emergency screening triggered; do not rely on this summary to rule out serious illness.');
    if (!s.suggested_discussion_points.includes('Immediate clinical assessment required.')) s.suggested_discussion_points.unshift('Immediate clinical assessment required.');
  }

  // Provenance must reference stored answers only.
  s.provenance = (Array.isArray(ai.provenance) ? ai.provenance : [])
    .map((p) => ({ field: String(p.field), answer_ids: (p.answer_ids || []).map((r) => refMap.get(r)).filter(Boolean) }))
    .filter((p) => p.answer_ids.length);
  s.partial = !!ctx.partial;
  s.safety_screening = ctx.emergency ? SAFETY_TRIGGERED : SAFETY_STANDARD;
  return s;
}

/** Deterministic template summary built only from stored answers (§8.9 fallback). */
export function templateSummary(ctx) {
  const h = ctx.history;
  const ans = (cat) => {
    const r = h.find((x) => x.category === cat && !x.declined);
    return r ? r.answer : null;
  };
  const first = h[0];
  const ai = {
    chief_complaint: first && !first.declined ? first.answer : null,
    symptom_description: first && !first.declined ? first.answer : null,
    onset: ans('onset'), duration: ans('duration'), severity: ans('severity'), location: ans('location'),
    functional_impact: ans('functional_impact'),
    associated_symptoms: ans('associated_symptoms') ? [ans('associated_symptoms')] : [],
    positive_findings: [], negative_findings: [],
    relevant_history: [ans('relevant_history'), ans('prior_episodes')].filter(Boolean),
    prior_actions: ans('prior_actions') ? [ans('prior_actions')] : [],
    missing_information: [],
    uncertainties: ['Automatically generated template summary (AI summary unavailable). Review the original answers.'],
    suggested_discussion_points: ['Review the original answers below; this summary was generated without AI.'],
    provenance: h.map((x, i) => ({ field: x.category || 'chief_complaint', answer_ids: [`ans_${i + 1}`] })),
  };
  const refMap = new Map(h.map((x, i) => [`ans_${i + 1}`, x.responseId]));
  return finalize(ai, ctx, refMap);
}

// Clinical summary generation (§8.9, §13). A separate AI call with a strict
// schema; every field is post-processed by the backend. On failure a
// deterministic template summary is produced so a session with answers is never
// left without a summary.
import { getProvider, AiUnavailableError } from './provider.js';
import { config } from '../config.js';
import { validateAiSummary, validateClinicalSummary, ajvErrors } from './schemas.js';
import { buildSummaryUserMessage, promptVersions } from './prompt.js';
import { bannedLanguage } from './validate.js';
import { sha256 } from '../lib/crypto.js';
import { DETAILS_QUESTION } from './fallbackQuestions.js';

export const NOT_COLLECTED = 'Not collected';
export const SAFETY_STANDARD = 'No warning signs identified by the configured screening questions. This does not rule out serious illness.';
export const SAFETY_URGENT = 'Urgent warning sign identified during the intake. The patient was told to alert staff now and continued the questionnaire. This summary does not rule out a serious condition.';
export const SAFETY_TRIGGERED = 'Emergency warning sign identified. Approved safety instructions displayed. This summary does not rule out a serious condition.';

const SINGLE = ['chief_complaint', 'symptom_description', 'onset', 'duration', 'severity', 'location', 'functional_impact'];
const LISTS = ['associated_symptoms', 'modifying_factors', 'positive_findings', 'negative_findings', 'relevant_history',
  'prior_actions', 'uncertainties', 'suggested_discussion_points'];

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
export async function generateSummary(ctx, { attempts = 3, retryDelayMs = config.ai.summaryRetryDelayMs } = {}) {
  const interactions = [];
  if (ctx.aiBlocked) {
    return { summary: templateSummary(ctx), isFallback: true, model: 'deterministic-template', promptVersion: 'template-v1', interactions };
  }
  const refMap = new Map(ctx.history.map((h, i) => [`ans_${i + 1}`, h.responseId]));
  const history = ctx.history.map((h, i) => ({ ...h, answerRef: `ans_${i + 1}` }));
  const provider = getProvider();
  const msg = buildSummaryUserMessage({ sessionRef: ctx.sessionRef, statusNote: STATUS_NOTES[ctx.outcome] || '', history });

  for (let i = 0; i < attempts; i++) {
    // The summary runs in the background, so wait a little before retrying after a provider failure.
    if (i > 0 && retryDelayMs > 0 && interactions[i - 1]?.validationStatus === 'provider_error') {
      await new Promise((r) => setTimeout(r, retryDelayMs * i));
    }
    const started = Date.now();
    const rec = { kind: 'summary', promptVersion: promptVersions.summary, model: provider.model, inputHash: sha256(msg),
      output: null, validationStatus: 'pending', errors: [], latencyMs: 0, usage: {} };
    interactions.push(rec);
    let res;
    try {
      res = await provider.summarize(msg);
    } catch (e) {
      rec.validationStatus = 'provider_error';
      rec.errors = [e instanceof AiUnavailableError ? 'provider_unavailable' : 'provider_exception'];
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
  for (const f of ['narrative', 'chief_complaint', 'symptom_description', 'suggested_discussion_points', 'uncertainties']) {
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
  const narrative = typeof ai.narrative === 'string' ? ai.narrative.trim().replace(/\s+/g, ' ') : '';
  s.narrative = narrative ? narrative.slice(0, 1200) : composeNarrative(s);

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
  if (!ctx.emergency && ctx.urgentWarning) {
    const p = 'Follow up on the urgent warning sign flagged during the intake.';
    if (!s.suggested_discussion_points.includes(p)) s.suggested_discussion_points.unshift(p);
  }
  s.safety_screening = ctx.emergency ? SAFETY_TRIGGERED : ctx.urgentWarning ? SAFETY_URGENT : SAFETY_STANDARD;
  return s;
}

/** Short plain narrative built only from the structured fields (template summaries, or when the AI gave none). */
export function composeNarrative(s) {
  const has = (v) => v && v !== NOT_COLLECTED && String(v).trim();
  const out = [];
  if (has(s.chief_complaint)) {
    let first = `Patient reports ${complaintPhrase(s.chief_complaint)}`;
    const extra = [];
    if (has(s.onset)) extra.push(`started ${lowerFirst(trimEnd(s.onset))}`);
    if (has(s.severity)) {
      const sev = lowerFirst(trimEnd(s.severity));
      extra.push(/^(?:mild|moderate|severe)$/.test(sev) ? `is currently ${sev}` : `has a severity described as ${sev}`);
    }
    if (extra.length) first += `, which ${joinAnd(extra)}`;
    out.push(`${first}.`);
  } else out.push('Reason for visit not given.');
  if (has(s.location) && !complaintPhrase(s.chief_complaint || '').includes(lowerFirst(trimEnd(s.location)))) {
    out.push(`The reported location is ${articled(lowerFirst(trimEnd(s.location)))}.`);
  }
  const assoc = items(s.associated_symptoms);
  if (assoc.none) out.push('The patient reports no associated symptoms.');
  else if (assoc.list.length) out.push(`Associated symptoms include ${joinAnd(assoc.list)}.`);
  const mod = items(s.modifying_factors).list;
  if (mod.length) {
    if (mod.every((x) => /^(?:better|worse)\b/.test(x))) out.push(`Symptoms are ${joinAnd(mod)}.`);
    else if (mod.every((x) => /\b(?:better|worse|improv|reliev|eases?|aggravat|trigger)/.test(x))) out.push(`${upperFirst(joinAnd(mod))}.`);
    else out.push(`Symptoms change with ${joinAnd(mod)}.`);
  }
  const tried = items(s.prior_actions);
  if (tried.none) out.push('The patient has not tried anything for it yet.');
  else if (tried.list.length) out.push(`The patient has tried ${joinAnd(tried.list)}.`);
  return out.join(' ');
}

// ── narrative wording helpers ──
const trimEnd = (v) => String(v).trim().replace(/[.!?;,\s]+$/, '');
const isAcronym = (w) => /^[A-Z0-9]{2,}\b/.test(w);
const lowerFirst = (v) => (isAcronym(v) ? v : v.charAt(0).toLowerCase() + v.slice(1));
const upperFirst = (v) => v.charAt(0).toUpperCase() + v.slice(1);
const joinAnd = (a) => (a.length <= 1 ? a.join('') : a.length === 2 ? `${a[0]} and ${a[1]}` : `${a.slice(0, -1).join(', ')}, and ${a[a.length - 1]}`);
const articled = (v) => v.replace(/^(center|centre|middle|front|back|side|top|bottom) of (?!(?:the|my|their|a|an)\b)/, '$1 of the ')
  .replace(/^(center|centre|middle|front|back|side|top|bottom) of\b/, 'the $1 of');
const NONE_ITEM = /^(?:none(?: of (?:these|the above))?|nothing(?: yet)?|no(?:ne)? other symptoms|i have(?:n'?t| not) tried anything(?: yet)?)$/i;

/** Answer list → lowercased items, splitting "A; B" multi-select answers; flags an only-"none" answer. */
function items(a) {
  const all = (Array.isArray(a) ? a : []).flatMap((x) => String(x).split(/;\s*/)).map(trimEnd).filter(Boolean);
  const list = all.filter((x) => !NONE_ITEM.test(x) && !/^not sure$/i.test(x)).map(lowerFirst);
  return { list, none: all.length > 0 && list.length === 0 && all.some((x) => NONE_ITEM.test(x)) };
}

/** The patient's own words as a third-person phrase: "I have a bad headache in my head." → "a bad headache in their head". */
export function complaintPhrase(v) {
  let t = trimEnd(String(v)).replace(/^patient reports:?\s*/i, '');
  t = t.replace(/^(?:i(?:'ve| have)? (?:been )?(?:having|had|have|got|gotten)|i'?m having|i am having|i(?:'m| am)? (?:feeling|feel)|having|got)\s+/i, '');
  t = t.replace(/\bmy\b/gi, 'their').replace(/\bmyself\b/gi, 'themselves').replace(/\bme\b/gi, 'them');
  return lowerFirst(t);
}

/** One part (onset, severity, frequency) of the fixed details screen answer, e.g. "Started: 1-3 days ago; …". */
export function detailPart(history, cat) {
  const part = DETAILS_QUESTION.options.find((p) => p.key === cat);
  const r = part && history.find((x) => x.category === 'details' && !x.declined);
  if (!r) return null;
  const m = new RegExp(`(?:^|; )${part.short}: ([^;]+)`).exec(r.answer);
  return m && !/^not sure$/i.test(m[1].trim()) ? m[1].trim() : null;
}

/** Deterministic template summary built only from stored answers (§8.9 fallback). */
export function templateSummary(ctx) {
  const h = ctx.history;
  const ans = (cat) => {
    const r = h.find((x) => x.category === cat && !x.declined);
    return r ? r.answer : detailPart(h, cat);
  };
  const first = h[0];
  const ai = {
    narrative: null, // composed from the fields in finalize()
    chief_complaint: first && !first.declined ? first.answer : null,
    symptom_description: first && !first.declined ? first.answer : null,
    onset: ans('onset'), duration: ans('duration'), severity: ans('severity'), location: ans('location'),
    functional_impact: ans('functional_impact'),
    associated_symptoms: ans('associated_symptoms') ? [ans('associated_symptoms')] : [],
    modifying_factors: ans('modifying_factors') ? [ans('modifying_factors')] : [],
    positive_findings: [], negative_findings: [],
    relevant_history: [ans('prior_episodes')].filter(Boolean),
    prior_actions: ans('prior_actions') ? [ans('prior_actions')] : [],
    uncertainties: ['Automatically generated template summary (AI summary unavailable). Review the original answers.'],
    suggested_discussion_points: ['Review the original answers below; this summary was generated without AI.'],
    provenance: h.map((x, i) => ({ field: x.category || 'chief_complaint', answer_ids: [`ans_${i + 1}`] })),
  };
  const refMap = new Map(h.map((x, i) => [`ans_${i + 1}`, x.responseId]));
  return finalize(ai, ctx, refMap);
}

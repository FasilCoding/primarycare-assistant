// Adaptive questioning engine (§8, §15.9). The backend enforces every limit;
// the model only proposes. Pure orchestration: callers persist the returned
// interactions and decision.
import { getProvider, AiUnavailableError } from './provider.js';
import { validateAiQuestion, ajvErrors, CATEGORIES } from './schemas.js';
import { semanticErrors } from './validate.js';
import { buildQuestionUserMessage, promptVersions } from './prompt.js';
import { pickFallback, FALLBACK_VERSION } from './fallbackQuestions.js';
import { sha256 } from '../lib/crypto.js';
import { config } from '../config.js';

const MAX_ATTEMPTS = 3; // 1 call + at most 2 retries/regenerations (§8.5, §8.6)

const PREFERRED_ORDER = ['onset', 'severity', 'location', 'associated_symptoms', 'progression', 'prior_actions',
  'functional_impact', 'frequency', 'prior_episodes', 'relevant_history', 'duration'];

function parseJson(raw) {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * @param ctx {
 *   sessionRef, questionsAnswered,
 *   history: [{ n, question, category, answer, declined }],   // latest revisions, redacted
 *   injectionDetected: boolean
 * }
 * @returns { decision, interactions, incidents }
 *   decision: { action: 'ask', question, source: 'ai'|'fallback' }
 *           | { action: 'complete', reason: 'sufficient_information'|'question_limit_reached' }
 *           | { action: 'help' }   // no question available; direct patient to front desk
 *   decision.aiConcern: string|null, decision.uncertainties: string[]
 */
export async function decideNext(ctx) {
  const interactions = [];
  const incidents = [];
  const maxQ = config.session.maxQuestions;

  if (ctx.questionsAnswered >= maxQ) {
    return { decision: { action: 'complete', reason: 'question_limit_reached', aiConcern: null, uncertainties: [] }, interactions, incidents };
  }

  const followUps = ctx.questionsAnswered - 1;
  const last2 = ctx.history.slice(-2);
  const patientDeclining = last2.length === 2 && last2.every((h) => h.declined);
  const minMet = followUps >= config.session.minFollowUps || patientDeclining;
  const prior = ctx.history.map((h) => ({ text: h.question, category: h.category }));
  const covered = new Set(ctx.history.map((h) => h.category).filter(Boolean));
  const uncovered = PREFERRED_ORDER.filter((c) => !covered.has(c));

  const fallback = (why) => {
    const fb = pickFallback([...covered], prior.map((p) => p.text), uncovered);
    incidents.push({ kind: why, detail: { fallback_version: FALLBACK_VERSION, used: !!fb } });
    if (!fb) return { action: 'help', aiConcern: null, uncertainties: [] };
    return { action: 'ask', question: fb, source: 'fallback', aiConcern: null, uncertainties: [] };
  };

  if (ctx.aiBlocked) {
    // De-identification unavailable: never send raw text; use the fallback bank.
    return { decision: fallback(ctx.aiBlocked), interactions, incidents };
  }

  if (ctx.injectionDetected) {
    // §8.7: log and continue with the fallback question.
    return { decision: fallback('prompt_injection_detected'), interactions, incidents };
  }

  const provider = getProvider();
  let retryErrors = [];
  let mustAsk = false;
  let aiConcern = null;
  let uncertainties = [];
  let outage = false;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const msg = buildQuestionUserMessage({
      sessionRef: ctx.sessionRef, history: ctx.history, questionsAnswered: ctx.questionsAnswered,
      followUpsAnswered: followUps, mustAsk, uncoveredCategories: uncovered.length ? uncovered : CATEGORIES, retryErrors,
    });
    const started = Date.now();
    const record = { kind: 'question', promptVersion: promptVersions.question, model: provider.model,
      inputHash: sha256(msg), output: null, validationStatus: 'pending', errors: [], latencyMs: 0, usage: {} };
    interactions.push(record);
    let res;
    try {
      res = await provider.nextQuestion(msg);
    } catch (e) {
      record.latencyMs = Date.now() - started;
      record.validationStatus = 'provider_error';
      record.errors = [e instanceof AiUnavailableError ? 'provider_unavailable' : 'provider_exception'];
      outage = true;
      continue;
    }
    record.latencyMs = Date.now() - started;
    record.output = res.raw;
    record.usage = res.usage || {};
    record.model = res.model || provider.model;
    if (res.error) { record.validationStatus = res.error; record.errors = [res.error]; retryErrors = [res.error]; continue; }

    const parsed = parseJson(res.raw);
    if (!parsed) { record.validationStatus = 'invalid_json'; record.errors = ['invalid_json']; retryErrors = ['output was not valid JSON']; continue; }
    if (!validateAiQuestion(parsed)) {
      record.validationStatus = 'schema_invalid';
      record.errors = ajvErrors(validateAiQuestion);
      retryErrors = record.errors.slice(0, 5);
      continue;
    }
    if (parsed.safety?.warning_detected) aiConcern = parsed.safety.concern || 'AI flagged a possible safety concern';
    uncertainties = parsed.uncertainties || [];

    if (parsed.action === 'complete') {
      if (parsed.question) { record.validationStatus = 'semantic_invalid'; record.errors = ['complete must not include a question']; retryErrors = record.errors; continue; }
      const administrative = parsed.complaint_type === 'administrative';
      if (!minMet && !administrative) {
        // §8.4: backend requires one more question from an uncovered category.
        record.validationStatus = 'completion_overridden';
        record.errors = ['minimum follow-up questions not met'];
        mustAsk = true;
        retryErrors = [];
        continue;
      }
      record.validationStatus = 'valid';
      return { decision: { action: 'complete', reason: 'sufficient_information', aiConcern, uncertainties }, interactions, incidents };
    }

    const q = parsed.question;
    const errs = semanticErrors(q, prior);
    if (errs.length) {
      record.validationStatus = errs.some((e) => e.startsWith('duplicate')) ? 'duplicate' : 'semantic_invalid';
      record.errors = errs;
      retryErrors = errs;
      continue;
    }
    record.validationStatus = 'valid';
    const question = {
      text: q.text.trim(), type: q.type, options: q.type === 'multiple_choice' ? q.options.map((o) => o.trim()) : [],
      multi_select: q.type === 'multiple_choice' && q.multi_select === true,
      allow_other_text: q.allow_other_text, other_text_required: q.other_text_required, category: q.category,
    };
    return { decision: { action: 'ask', question, source: 'ai', aiConcern, uncertainties }, interactions, incidents };
  }

  const fb = fallback(outage ? 'ai_outage' : 'ai_validation_failure');
  fb.aiConcern = aiConcern;
  fb.uncertainties = uncertainties;
  return { decision: fb, interactions, incidents };
}

// Summary generation job (§8.9, §13.3). Runs asynchronously with an
// idempotency guard; the sweeper retries any terminal session that has answers
// but no summary, so a session is never left without one.
import { tenant } from '../db/index.js';
import { generateSummary } from '../ai/summary.js';
import { deidentifyForAi } from '../lib/deid.js';
import { encrypt } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { log } from '../lib/http.js';
import { notify } from './notifications.js';

const inFlight = new Set();

/**
 * Load the latest-revision Q&A for a session (raw, inside a transaction) plus the
 * context needed to de-identify it. Call prepareForAi() outside the transaction
 * before anything is sent to an AI provider.
 */
export async function loadHistory(q, sessionId) {
  const rows = await q(`select q.id as question_id, q.question_number as n, q.text as question, q.category, q.type,
                               r.id as response_id, r.response_value, r.additional_text, r.declined
                        from clinical.intake_questions q
                        join clinical.intake_responses r on r.question_id = q.id and r.is_current
                        where q.session_id = $1 order by q.question_number`, [sessionId]);
  const p = await q.one(`select p.name from identity.session_identity_links l join identity.patients p on p.id = l.patient_id
                         where l.session_id = $1`, [sessionId]);
  const s = await q.one(`select s.started_at, s.created_at, pr.timezone from clinical.intake_sessions s
                         join core.practices pr on pr.id = s.practice_id where s.id = $1`, [sessionId]);
  const history = rows.map((r) => ({
    n: r.n, questionId: r.question_id, responseId: r.response_id, question: r.question,
    category: r.n === 1 ? 'reason_for_visit' : r.category, type: r.type,
    answer: [r.response_value, r.additional_text].filter(Boolean).join(' — '), declined: r.declined,
  }));
  const deidCtx = { knownNames: p ? p.name.split(/\s+/) : [], referenceDate: s?.started_at || s?.created_at || new Date(), timezone: s?.timezone };
  return { history, deidCtx };
}

/**
 * De-identify answers for an AI call (outside any DB transaction: the NER call is network I/O).
 * Returns { history, redactions } or { blocked: 'deid_unavailable' } when the required NER pass failed.
 */
export async function prepareForAi(history, deidCtx) {
  let redactions = 0;
  try {
    const out = [];
    for (const h of history) {
      const r = await deidentifyForAi(h.answer, deidCtx);
      redactions += r.count;
      out.push({ ...h, answer: r.text });
    }
    return { history: out, redactions };
  } catch (e) {
    log.warn('deid_unavailable', { message: String(e.message).slice(0, 160) });
    return { blocked: 'deid_unavailable', history, redactions: 0 };
  }
}

export async function persistInteractions(q, practiceId, sessionId, interactions) {
  for (const it of interactions) {
    await q(`insert into clinical.ai_interactions (practice_id, session_id, request_id, kind, prompt_version, model, input_hash,
               output_enc, validation_status, validation_errors, latency_ms, input_tokens, output_tokens)
             values ($1,$2,gen_random_uuid()::text,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [practiceId, sessionId, it.kind, it.promptVersion, it.model, it.inputHash, it.output ? encrypt(it.output) : null,
      it.validationStatus, JSON.stringify((it.errors || []).slice(0, 10)), it.latencyMs, it.usage?.input_tokens ?? null,
      it.usage?.output_tokens ?? null]);
  }
}

function outcomeOf(s) {
  if (s.status === 'completed') return s.completion_reason === 'question_limit_reached' ? 'question_limit_reached' : 'completed';
  return s.status;
}

/** Fire-and-forget summary generation. */
export function scheduleSummary(practiceId, sessionId, opts = {}) {
  const key = `${sessionId}:${opts.regenerate ? 'regen' : 'auto'}`;
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  const p = runSummary(practiceId, sessionId, opts)
    .catch(async (e) => {
      log.error('summary_job_failed', { session_id: sessionId, message: String(e.message).slice(0, 200) });
      await tenant(practiceId, (q) => q(`update clinical.intake_sessions set summary_status = 'failed' where id = $1`, [sessionId])).catch(() => {});
    })
    .finally(() => inFlight.delete(key));
  return p;
}

export async function runSummary(practiceId, sessionId, { regenerate = false, actor = null } = {}) {
  const prep = await tenant(practiceId, async (q) => {
    const s = await q.one(`select * from clinical.intake_sessions where id = $1`, [sessionId]);
    if (!s || s.questions_answered < 1) return null;
    const existing = await q.one(`select max(version) as v from clinical.clinical_summaries where session_id = $1`, [sessionId]);
    if (existing?.v && !regenerate) return null;
    const { history, deidCtx } = await loadHistory(q, sessionId);
    const alerts = await q(`select severity from clinical.safety_alerts where session_id = $1`, [sessionId]);
    await q(`update clinical.intake_sessions set summary_status = 'pending' where id = $1`, [sessionId]);
    const emergency = s.status === 'stopped_emergency' || alerts.some((a) => a.severity === 'life_threatening');
    return { s, history, deidCtx, emergency, urgentWarning: !emergency && alerts.length > 0 };
  });
  if (!prep) return null;
  const { s, emergency, urgentWarning } = prep;
  const outcome = outcomeOf(s);
  const partial = outcome !== 'completed';

  // AI sees only de-identified answers. If de-identification is unavailable, the
  // template summary is built locally from the original answers (nothing leaves the server).
  const ready = await prepareForAi(prep.history, prep.deidCtx);
  const result = await generateSummary({ sessionRef: `S-${sessionId.slice(0, 8)}`, outcome, partial, emergency, urgentWarning, history: ready.history,
    uncertainties: [], aiBlocked: ready.blocked || null });

  if (result.isFallback) {
    // No patient data in the log: only why each attempt failed.
    log.warn('summary_fallback', { session_ref: sessionId.slice(0, 8), reason: ready.blocked || 'ai_failed',
      attempts: result.interactions.map((i) => [i.validationStatus, ...(i.errors || [])].join(':')) });
  }
  return tenant(practiceId, async (q) => {
    await persistInteractions(q, practiceId, sessionId, result.interactions);
    const v = await q.one(`select coalesce(max(version), 0) + 1 as v from clinical.clinical_summaries where session_id = $1`, [sessionId]);
    const row = await q.one(`insert into clinical.clinical_summaries (practice_id, session_id, version, summary_json, is_partial, is_fallback,
                               review_status, ai_model, prompt_version)
                             values ($1,$2,$3,$4,$5,$6,'awaiting_review',$7,$8) returning id, version`,
    [practiceId, sessionId, v.v, JSON.stringify(result.summary), result.summary.partial, result.isFallback, result.model, result.promptVersion]);
    await q(`update clinical.intake_sessions set summary_status = 'ready' where id = $1`, [sessionId]);
    await audit(q, { practiceId, actorType: actor ? 'staff' : 'ai', actorId: actor?.userId || result.model, sessionId,
      action: regenerate ? 'summary.regenerate' : 'summary.generate', resourceType: 'clinical_summary', resourceId: row.id,
      metadata: { version: row.version, fallback: result.isFallback, partial: result.summary.partial } });
    if (result.isFallback) {
      await q(`insert into core.ops_incidents (practice_id, kind, detail) values ($1,'summary_fallback',$2)`,
        [practiceId, JSON.stringify({ session_ref: sessionId.slice(0, 8) })]);
    }
    await notify(q, practiceId, { type: 'summary_ready', audience: 'clinical', sessionId });
    return row;
  });
}

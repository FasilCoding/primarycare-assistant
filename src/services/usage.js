// Detailed per-practice usage statistics (aggregates only, no PHI).
// Shown to platform administrators on request; practice admins see only patient counts.
import { tenant } from '../db/index.js';
import { config } from '../config.js';

// Rough AI cost estimate (USD per million input/output tokens). Placeholder rates:
// confirm against current Anthropic pricing before relying on these numbers.
const AI_RATES = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5] };

export async function practiceUsage(practiceId, days = 30) {
  const d = String(Math.min(365, Math.max(1, Number.parseInt(days, 10) || 30)));
  const out = await tenant(practiceId, async (q) => {
    const since = `now() - ($2 || ' days')::interval`;
    const byStatus = await q(`select status, count(*)::int as n from clinical.intake_sessions
                              where practice_id = $1 and created_at > ${since} group by status order by n desc`, [practiceId, d]);
    const agg = await q.one(`select count(*)::int as sessions,
                                    round(avg(questions_answered) filter (where status = 'completed'), 2) as avg_questions,
                                    round(avg(extract(epoch from (completed_at - started_at)) / 60) filter (where status = 'completed'), 1) as avg_minutes
                             from clinical.intake_sessions where practice_id = $1 and created_at > ${since}`, [practiceId, d]);
    const patients = await q.one(`select count(distinct patient_id)::int as n from core.billing_usage
                                  where practice_id = $1 and occurred_at > ${since}`, [practiceId, d]);
    const sms = await q.one(`select count(*)::int as messages, coalesce(sum(segments),0)::int as segments, coalesce(sum(cost_cents),0)::float as cost_cents,
                                    count(*) filter (where status = 'delivered')::int as delivered,
                                    count(*) filter (where status in ('failed','undelivered'))::int as failed
                             from core.sms_messages where practice_id = $1 and created_at > ${since}`, [practiceId, d]);
    const ai = await q.one(`select count(*)::int as calls, coalesce(sum(input_tokens),0)::int as input_tokens, coalesce(sum(output_tokens),0)::int as output_tokens,
                                   count(*) filter (where validation_status <> 'valid')::int as invalid
                            from clinical.ai_interactions where practice_id = $1 and created_at > ${since}`, [practiceId, d]);
    const alerts = await q.one(`select count(*)::int as total, count(*) filter (where resolution_category = 'false_positive')::int as false_positives,
                                       round(avg(extract(epoch from (acknowledged_at - created_at))) filter (where acknowledged_at is not null))::int as avg_ack_seconds
                                from clinical.safety_alerts where practice_id = $1 and created_at > ${since}`, [practiceId, d]);
    return { days: Number(d), patients: patients.n, byStatus, ...agg, sms, ai, alerts };
  });
  const [pin, pout] = AI_RATES[config.ai.model] || [0, 0];
  out.ai.estimated_cost_usd = Number(((out.ai.input_tokens * pin + out.ai.output_tokens * pout) / 1e6).toFixed(2));
  return out;
}

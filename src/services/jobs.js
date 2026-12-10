// Scheduled jobs (§15.4): link expiry, summary guarantee, emergency alert
// escalation, retention purge with legal hold, and housekeeping. Each job is
// idempotent and records its last run for the platform health page.
import { sys, tenant } from '../db/index.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import { log } from '../lib/http.js';
import { expireSession } from './sessions.js';
import { scheduleSummary } from './summaries.js';
import { notify, sendEscalation, publish } from './notifications.js';
import { getSmsProvider } from './sms.js';
import { runBilling } from './billing.js';

async function recordRun(name, fn) {
  try {
    await fn();
    await sys((q) => q(`insert into core.job_runs (name, last_run_at, last_status, failures) values ($1, now(), 'ok', 0)
                        on conflict (name) do update set last_run_at = now(), last_status = 'ok', last_error = null`, [name]));
  } catch (e) {
    log.error('job_failed', { job: name, message: String(e.message).slice(0, 200) });
    await sys(async (q) => {
      await q(`insert into core.job_runs (name, last_run_at, last_status, last_error, failures) values ($1, now(), 'error', $2, 1)
               on conflict (name) do update set last_run_at = now(), last_status = 'error', last_error = $2, failures = core.job_runs.failures + 1`,
      [name, String(e.message).slice(0, 300)]);
      await q(`insert into core.dead_letters (job, idempotency_key, error) values ($1, $2, $3)`,
        [name, `${name}:${new Date().toISOString().slice(0, 16)}`, String(e.message).slice(0, 300)]);
    }).catch(() => {});
  }
}

export async function expireDue() {
  const due = await sys((q) => q(`select id, practice_id from clinical.intake_sessions
                                  where status in ('link_sent','started','in_progress') and expires_at < now() limit 200`));
  for (const s of due) await expireSession(s.practice_id, s.id);
}

/** Never leave a terminal session with answers and no summary (§8.9, §16.3). */
export async function ensureSummaries() {
  const rows = await sys((q) => q(`select s.id, s.practice_id from clinical.intake_sessions s
                                   where s.status in ('completed','stopped_patient_called_in','stopped_emergency','stopped_by_patient','expired','cancelled')
                                     and s.questions_answered > 0
                                     and not exists (select 1 from clinical.clinical_summaries c where c.session_id = s.id)
                                     and coalesce(s.completed_at, s.terminated_at, s.created_at) < now() - interval '20 seconds'
                                   limit 50`));
  for (const r of rows) scheduleSummary(r.practice_id, r.id);
}

/** §10.4: escalate after 2 minutes unacknowledged, repeat every 5 minutes. */
export async function escalateAlerts() {
  const { firstEscalationSeconds: first, repeatEscalationSeconds: repeat } = config.alerts;
  const rows = await sys((q) => q(`
    select a.id, a.practice_id, a.session_id, a.escalation_count, st.escalation_contacts
    from clinical.safety_alerts a join core.practice_settings st on st.practice_id = a.practice_id
    where a.status = 'active'
      and ((a.last_escalated_at is null and a.created_at < now() - ($1 || ' seconds')::interval)
        or (a.last_escalated_at is not null and a.last_escalated_at < now() - ($2 || ' seconds')::interval))`,
  [String(first), String(repeat)]));
  for (const a of rows) {
    await tenant(a.practice_id, async (q) => {
      await q(`update clinical.safety_alerts set escalation_count = escalation_count + 1, last_escalated_at = now() where id = $1`, [a.id]);
      const contacts = (a.escalation_contacts || '').split(/[,;\n]/).map((c) => c.trim()).filter(Boolean);
      const admins = await q(`select m.user_id from core.staff_practice_memberships m where m.practice_id = $1 and m.role = 'practice_admin' and m.active`,
        [a.practice_id]);
      for (const c of contacts) await sendEscalation(c, a.practice_id, a.session_id);
      for (const ad of admins) await notify(q, a.practice_id, { type: 'alert_escalation', audience: 'admin', recipientId: ad.user_id, sessionId: a.session_id });
      await notify(q, a.practice_id, { type: 'alert_escalation', audience: 'clinical', sessionId: a.session_id,
        extra: { escalation: a.escalation_count + 1 } });
      await audit(q, { practiceId: a.practice_id, actorType: 'system', actorId: 'escalation_job', sessionId: a.session_id,
        action: 'safety.alert_escalated', resourceType: 'safety_alert', resourceId: a.id,
        metadata: { escalation: a.escalation_count + 1, external_contacts: contacts.length } });
    });
  }
}

/** Delete one session's clinical data (used by retention purge and DSR purge). Audit metadata is retained. */
export async function purgeSession(q, sessionId) {
  await q(`delete from clinical.ai_interactions where session_id = $1`, [sessionId]);
  await q(`delete from clinical.intake_sessions where id = $1`, [sessionId]); // cascades to clinical children
  await q(`delete from identity.session_identity_links where session_id = $1`, [sessionId]);
  await q(`delete from core.idempotency_keys where session_id = $1`, [sessionId]);
}

/** §13.7, §14.10 retention schedule. */
export async function retentionPurge() {
  const practices = await sys((q) => q(`select p.id, p.legal_hold, s.retention_days from core.practices p
                                        join core.practice_settings s on s.practice_id = p.id`));
  for (const p of practices) {
    if (p.legal_hold) continue;
    await tenant(p.id, async (q) => {
      const due = await q(`select id from clinical.intake_sessions
                           where not legal_hold and status in ('completed','stopped_patient_called_in','stopped_emergency','stopped_by_patient','expired','cancelled')
                             and coalesce(completed_at, terminated_at, created_at) < now() - ($1 || ' days')::interval
                             and not exists (select 1 from clinical.safety_alerts a where a.session_id = intake_sessions.id and a.status <> 'resolved')
                           limit 500`, [String(p.retention_days)]);
      for (const s of due) await purgeSession(q, s.id);
      // Identity rows with no remaining sessions.
      const orphans = await q(`delete from identity.patients pt where not exists
                                 (select 1 from identity.session_identity_links l where l.patient_id = pt.id)
                               and pt.created_at < now() - ($1 || ' days')::interval returning id`, [String(p.retention_days)]);
      if (due.length || orphans.length) {
        await audit(q, { practiceId: p.id, actorType: 'system', actorId: 'retention_job', action: 'retention.purge',
          metadata: { sessions: due.length, patients: orphans.length, retention_days: p.retention_days } });
      }
    });
  }
  await sys(async (q) => {
    await q(`delete from clinical.ai_interactions where created_at < now() - interval '7 days'`);
    await q(`delete from core.sms_messages where created_at < now() - interval '90 days'`);
    await q(`delete from core.idempotency_keys where expires_at < now()`);
    await q(`delete from core.notifications where created_at < now() - interval '30 days'`);
    await q(`delete from clinical.verify_attempts where created_at < now() - interval '1 day'`);
    await q(`delete from core.staff_sessions where expires_at < now() - interval '1 day'`);
    await q(`delete from core.platform_sessions where expires_at < now() - interval '1 day'`);
    await q(`delete from identity.consents where granted_at < now() - interval '6 years'`);
    await q(`select set_config('app.audit_purge', 'on', true)`);
    await q(`delete from core.audit_logs where timestamp < now() - interval '6 years'`);
  });
}

export async function expireBreakGlass() {
  await sys((q) => q(`update core.break_glass_grants set status = 'expired' where status = 'approved' and expires_at < now()`));
}

/** Apply an SMS delivery event from the provider (webhook or dev simulation). */
export async function handleSmsStatus(providerMessageId, status, errorCode = null) {
  const map = { queued: 'queued', accepted: 'queued', sending: 'sent', sent: 'sent', delivered: 'delivered', failed: 'failed', undelivered: 'undelivered' };
  const st = map[String(status).toLowerCase()];
  if (!st || !providerMessageId) return;
  const row = await sys((q) => q.one(`update core.sms_messages set status = $2, error_code = coalesce($3, error_code),
                                        delivered_at = case when $2 = 'delivered' then now() else delivered_at end
                                      where provider_message_id = $1 returning practice_id, session_id`, [providerMessageId, st, errorCode]));
  if (row) {
    publish(row.practice_id, { type: 'session_updated', session_id: row.session_id, audience: 'all' });
    if (st === 'failed' || st === 'undelivered') {
      await tenant(row.practice_id, (q) => notify(q, row.practice_id, { type: 'sms_failed', audience: 'all', sessionId: row.session_id }));
    }
  }
}

let timers = [];
let lastPurge = 0;
let lastBilling = 0;

export function startJobs() {
  getSmsProvider().onStatus = (id, st, err) => handleSmsStatus(id, st, err).catch(() => {});
  if (!config.jobs.enabled) return;
  const tick = async () => {
    await recordRun('expire_sessions', expireDue);
    await recordRun('ensure_summaries', ensureSummaries);
    await recordRun('escalate_alerts', escalateAlerts);
    await recordRun('expire_break_glass', expireBreakGlass);
    if (Date.now() - lastBilling > 300_000) {
      lastBilling = Date.now();
      await recordRun('billing', runBilling);
    }
    if (Date.now() - lastPurge > 3600_000) {
      lastPurge = Date.now();
      await recordRun('retention_purge', retentionPurge);
    }
  };
  timers.push(setInterval(() => { tick().catch(() => {}); }, config.jobs.sweepSeconds * 1000));
  setTimeout(() => tick().catch(() => {}), 2000);
}

export function stopJobs() {
  timers.forEach(clearInterval);
  timers = [];
}

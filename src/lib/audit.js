// Append-only, hash-chained audit log (§14.8). Metadata must not contain PHI
// beyond identifiers needed to trace the action.
import { sha256 } from './crypto.js';

// Canonical JSON (sorted keys) so the hash survives jsonb key reordering.
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Write an audit record inside the caller's transaction.
 * @param q   query function from tx()
 * @param e   { practiceId, actorType, actorId, sessionId, action, resourceType, resourceId, ip, userAgent, metadata }
 */
export async function audit(q, e) {
  // Lock the chain head so the hash chain is linear.
  const head = await q.one(`update core.audit_chain_head set seq = seq + 1 where id = 1 returning seq, last_hash`);
  const ts = new Date().toISOString();
  const metadata = e.metadata || {};
  const body = canon([Number(head.seq), e.practiceId || null, e.actorType, e.actorId || null, e.sessionId || null,
    e.action, e.resourceType || null, e.resourceId || null, ts, metadata]);
  const hash = sha256(head.last_hash + body);
  await q(`insert into core.audit_logs (seq, practice_id, actor_type, actor_id, session_id, action, resource_type,
             resource_id, timestamp, ip, user_agent, metadata, prev_hash, hash)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
  [head.seq, e.practiceId || null, e.actorType, e.actorId || null, e.sessionId || null, e.action,
    e.resourceType || null, e.resourceId || null, ts, e.ip || null, (e.userAgent || '').slice(0, 300) || null,
    JSON.stringify(metadata), head.last_hash, hash]);
  await q(`update core.audit_chain_head set last_hash = $1 where id = 1`, [hash]);
}

/** Build the audit actor fields from an Express request with req.staff / req.platformAdmin. */
export function actorFrom(req) {
  if (req.staff) {
    return { actorType: 'staff', actorId: req.staff.userId, practiceId: req.staff.practiceId,
      ip: req.ip, userAgent: req.get('user-agent') };
  }
  if (req.platformAdmin) {
    return { actorType: 'platform_admin', actorId: req.platformAdmin.id, ip: req.ip, userAgent: req.get('user-agent') };
  }
  return { actorType: 'patient', ip: req.ip, userAgent: req.get('user-agent') };
}

/** Verify the hash chain (used by the platform health page and tests). */
export async function verifyAuditChain(q) {
  const rows = await q(`select seq, practice_id, actor_type, actor_id, session_id, action, resource_type, resource_id,
                               timestamp, metadata, prev_hash, hash from core.audit_logs order by seq`);
  let prev = null;
  for (const r of rows) {
    if (prev && r.prev_hash !== prev.hash) return { ok: false, brokenAt: Number(r.seq) };
    const ts = new Date(r.timestamp).toISOString();
    const body = canon([Number(r.seq), r.practice_id, r.actor_type, r.actor_id, r.session_id, r.action,
      r.resource_type, r.resource_id, ts, r.metadata]);
    if (sha256(r.prev_hash + body) !== r.hash) return { ok: false, brokenAt: Number(r.seq) };
    prev = r;
  }
  return { ok: true, count: rows.length };
}

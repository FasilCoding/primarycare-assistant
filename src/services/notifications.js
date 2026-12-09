// Near-real-time staff notifications over Server-Sent Events (§13.4) plus the
// persisted notifications table. Payloads are generic — never PHI (§10.4).
import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.setMaxListeners(1000);

/** Publish an event to every connected staff client of a practice. */
export function publish(practiceId, event) {
  bus.emit(`practice:${practiceId}`, { ...event, at: new Date().toISOString() });
}

export function subscribe(practiceId, fn) {
  const key = `practice:${practiceId}`;
  bus.on(key, fn);
  return () => bus.off(key, fn);
}

/** Persist a generic notification inside the caller's transaction and publish it after commit. */
export async function notify(q, practiceId, { type, audience = 'clinical', sessionId = null, recipientId = null, extra = {} }) {
  const payload = { session_ref: sessionId ? sessionId.slice(0, 8) : null, session_id: sessionId, ...extra };
  await q(`insert into core.notifications (practice_id, recipient_id, audience, type, payload) values ($1,$2,$3,$4,$5)`,
    [practiceId, recipientId, audience, type, JSON.stringify(payload)]);
  queueMicrotask(() => publish(practiceId, { type, audience, ...payload }));
}

/** Escalation channel (SMS/email) for unacknowledged alerts. Generic text only. */
export const escalationOutbox = [];
export async function sendEscalation(contact, practiceId, sessionId) {
  const text = `URGENT: An intake safety alert (ref ${sessionId.slice(0, 8)}) is awaiting acknowledgment. Please check the clinical dashboard now.`;
  escalationOutbox.push({ contact, practiceId, text, at: new Date().toISOString() });
  if (escalationOutbox.length > 200) escalationOutbox.shift();
  return text;
}

// Test harness: in-memory PGlite, app on an ephemeral port, cookie-jar HTTP client.
// All data here is synthetic.
process.env.NODE_ENV = 'test';
process.env.AI_PROVIDER = process.env.AI_PROVIDER || 'mock';

const { initDb, closeDb, sys } = await import('../src/db/index.js');
const { createApp } = await import('../src/server.js');
const { hashPassword, encrypt, totp, newTotpSecret } = await import('../src/lib/crypto.js');
const { devOutbox } = await import('../src/services/sms.js');
const { resetRateLimits } = await import('../src/lib/rateLimit.js');

export { sys, devOutbox, totp };
export const PASSWORD = 'TestPassword123';

let server = null;
export let baseUrl = '';

export async function startServer() {
  await initDb();
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return baseUrl;
}

export async function stopServer() {
  if (server) await new Promise((r) => server.close(r));
  server = null;
  await closeDb();
}

export function resetLimits() { resetRateLimits?.(); }

/** Create a practice with one user per role. Returns { practiceId, users: { role: {email, secret} } }. */
export async function createPractice(name, settings = {}) {
  return sys(async (q) => {
    const p = await q.one(`insert into core.practices (name) values ($1) returning id`, [name]);
    await q(`insert into core.practice_settings (practice_id, display_name, verification_mode, front_desk_can_call_in)
             values ($1,$2,$3,$4)`, [p.id, name, settings.verificationMode || 'last4', settings.frontDeskCanCallIn ?? false]);
    const users = {};
    for (const role of ['front_desk', 'nurse', 'physician', 'practice_admin']) {
      const email = `${role}.${p.id.slice(0, 8)}@example.test`;
      const secret = newTotpSecret();
      const u = await q.one(`insert into core.staff_users (name, email, password_hash, mfa_secret_enc, mfa_enabled)
                             values ($1,$2,$3,$4,true) returning id`, [`Test ${role}`, email, hashPassword(PASSWORD), encrypt(secret)]);
      await q(`insert into core.staff_practice_memberships (user_id, practice_id, role) values ($1,$2,$3)`, [u.id, p.id, role]);
      users[role] = { id: u.id, email, secret };
    }
    return { practiceId: p.id, users };
  });
}

/** Minimal cookie-jar client. */
export function client() {
  const jar = new Map();
  let csrf = null;
  async function call(method, path, body, headers = {}) {
    const h = { ...headers };
    if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) h['content-type'] = 'application/json';
    if (csrf && method !== 'GET') h['x-csrf-token'] = csrf;
    const res = await fetch(baseUrl + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (v === '' || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k); else jar.set(k, v);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text, headers: res.headers };
  }
  return {
    jar,
    get: (p, h) => call('GET', p, undefined, h),
    post: (p, b = {}, h) => call('POST', p, b, h),
    put: (p, b = {}, h) => call('PUT', p, b, h),
    setCsrf: (c) => { csrf = c; },
  };
}

/** Log in a staff user through the real auth endpoints and select the practice. */
export async function staffClient(user, practiceId) {
  const c = client();
  const l = await c.post('/api/auth/login', { email: user.email, password: PASSWORD });
  if (l.status !== 200) throw new Error(`login failed ${l.status}`);
  const m = await c.post('/api/auth/mfa', { code: totp(user.secret) });
  if (m.status !== 200) throw new Error(`mfa failed ${m.status}`);
  const me = await c.get('/api/auth/me');
  c.setCsrf(me.body.csrf);
  if (practiceId) {
    const s = await c.post('/api/auth/practice', { practiceId });
    if (s.status !== 200) throw new Error(`practice select failed ${s.status}`);
  }
  return c;
}

let phoneSeq = 1000;
/** A unique valid synthetic US mobile number (avoids 555-01xx and the 0000 failure suffix). */
export function nextPhone() {
  phoneSeq += 1;
  return `(312) 482-${String(phoneSeq).padStart(4, '0')}`;
}

/** Front desk creates a session; returns { sessionId, token, phone, last4 }. */
export async function createIntake(fd, { name = 'Jordan Testpatient', phone = nextPhone() } = {}) {
  const r = await fd.post('/api/staff/sessions', { name, phone, smsConsent: true, readBackConfirmed: true });
  if (r.status !== 201) throw new Error(`create session failed ${r.status} ${r.text}`);
  const digits = phone.replace(/\D/g, '');
  const msg = devOutbox.find((m) => m.to.endsWith(digits.slice(-10)));
  const token = /\/i\/([A-Za-z0-9_-]+)/.exec(msg.body)[1];
  return { sessionId: r.body.sessionId, token, phone, last4: digits.slice(-4), created: r.body };
}

/** Patient opens the link, acknowledges, verifies. Returns the patient client. */
export async function patientStart(token, last4) {
  const p = client();
  await p.post('/api/patient/open', { token });
  const a = await p.post('/api/patient/acknowledge', { token, acknowledged: true });
  if (a.status !== 200) throw new Error(`ack failed ${a.status}`);
  const v = await p.post('/api/patient/verify', { token, last4 });
  if (v.status !== 200) throw new Error(`verify failed ${v.status} ${v.text}`);
  return p;
}

let keySeq = 0;
export const idem = () => `k_${Date.now()}_${++keySeq}_test`;

/** Answer the current question with a reasonable synthetic value. */
export async function answerCurrent(p, state, override) {
  const q = state.question;
  let body;
  if (override) body = { questionId: q.id, idempotencyKey: idem(), ...override };
  else if (q.type === 'free_text') body = { questionId: q.id, idempotencyKey: idem(), value: 'Lower left side' };
  else if (q.type === 'details') body = { questionId: q.id, idempotencyKey: idem(), parts: Object.fromEntries(q.options.map((p) => [p.key, p.options[0]])) };
  else {
    const opt = q.options.find((o) => !/^other$/i.test(o)) || q.options[0];
    body = { questionId: q.id, idempotencyKey: idem(), value: opt };
  }
  return p.post('/api/patient/answer', body);
}

export async function waitFor(fn, { timeout = 8000, interval = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, interval));
  }
}

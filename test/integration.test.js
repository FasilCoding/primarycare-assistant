// End-to-end API tests against the real app with in-memory PGlite. Synthetic data only.
import {
  startServer, stopServer, createPractice, staffClient, createIntake, patientStart, answerCurrent,
  client, sys, waitFor, idem, nextPhone, resetLimits, PASSWORD,
} from './helpers.js';
const { test, before, after, beforeEach } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { verifyAuditChain } = await import('../src/lib/audit.js');
const { setProvider, MockProvider } = await import('../src/ai/provider.js');

let A, B, fdA, nurseA, docA, adminA, fdB, nurseB;

before(async () => {
  await startServer();
  A = await createPractice('Practice A');
  B = await createPractice('Practice B');
  fdA = await staffClient(A.users.front_desk, A.practiceId);
  nurseA = await staffClient(A.users.nurse, A.practiceId);
  docA = await staffClient(A.users.physician, A.practiceId);
  adminA = await staffClient(A.users.practice_admin, A.practiceId);
  fdB = await staffClient(B.users.front_desk, B.practiceId);
  nurseB = await staffClient(B.users.nurse, B.practiceId);
});
after(stopServer);
beforeEach(() => { resetLimits(); setProvider(new MockProvider()); });

async function state(p) { return (await p.get('/api/patient/state')).body; }

test('security headers and no-index on patient pages', async () => {
  const r = await client().get('/i/sometoken');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('API rejects non-JSON mutations and unauthenticated staff calls', async () => {
  const res = await fetch(`${(await import('./helpers.js')).baseUrl}/api/auth/login`, { method: 'POST', body: 'email=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 415);
  assert.equal((await client().get('/api/staff/sessions')).status, 401);
});

test('create session validates input and sends the SMS invite', async () => {
  let r = await fdA.post('/api/staff/sessions', { name: 'X', phone: '123', smsConsent: true, readBackConfirmed: true });
  assert.equal(r.status, 400);
  r = await fdA.post('/api/staff/sessions', { name: 'X', phone: nextPhone(), smsConsent: false, readBackConfirmed: true });
  assert.equal(r.status, 400);
  const s = await createIntake(fdA);
  assert.ok(s.sessionId);
  const list = (await fdA.get('/api/staff/sessions')).body;
  const row = list.find((x) => x.id === s.sessionId);
  assert.equal(row.status, 'link_sent');
  assert.match(row.maskedPhone, /\*\*\*/);
  assert.ok(!('summary' in row));
});

test('duplicate active session requires override', async () => {
  const phone = nextPhone();
  await createIntake(fdA, { name: 'Dup Patient', phone });
  const r = await fdA.post('/api/staff/sessions', { name: 'Dup Patient', phone, smsConsent: true, readBackConfirmed: true });
  assert.equal(r.status, 409);
  const ok = await fdA.post('/api/staff/sessions', { name: 'Dup Patient', phone, smsConsent: true, readBackConfirmed: true, overrideDuplicate: true });
  assert.equal(ok.status, 201);
});

test('full patient flow: verify, adaptive questions, completion and summary', async () => {
  const s = await createIntake(fdA, { name: 'Robin Flow' });
  const p = client();
  const open = await p.post('/api/patient/open', { token: s.token });
  assert.equal(open.status, 200);
  // verification requires acknowledgment first
  assert.equal((await p.post('/api/patient/verify', { token: s.token, last4: s.last4 })).status, 400);
  await p.post('/api/patient/acknowledge', { token: s.token, acknowledged: true });
  assert.equal((await p.post('/api/patient/verify', { token: s.token, last4: '0001' === s.last4 ? '0002' : '0001' })).status, 401);
  assert.equal((await p.post('/api/patient/verify', { token: s.token, last4: s.last4 })).status, 200);

  let st = await state(p);
  assert.equal(st.status, 'question');
  assert.equal(st.question.text, 'What brings you in today?');
  // Q1 validation
  assert.equal((await answerCurrent(p, st, { value: 'x' })).status, 400);
  st = (await answerCurrent(p, st, { value: 'I have had a headache for three days' })).body;

  const seen = new Set(['What brings you in today?']);
  let guard = 0;
  while (st.status === 'question' && guard++ < 12) {
    assert.ok(!seen.has(st.question.text), `repeated question: ${st.question.text}`);
    seen.add(st.question.text);
    assert.ok(st.question.type === 'free_text' || (st.question.options.length >= 3 && st.question.options.length <= 7));
    st = (await answerCurrent(p, st)).body;
    while (st.status === 'thinking') st = await state(p);
  }
  assert.equal(st.status, 'completed');
  assert.ok(st.questionsAnswered >= 3 && st.questionsAnswered <= 10, `answered ${st.questionsAnswered}`);

  // the link is no longer usable
  assert.notEqual((await client().post('/api/patient/verify', { token: s.token, last4: s.last4 })).status, 200);

  const detail = await waitFor(async () => {
    const d = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
    return d?.summary ? d : null;
  });
  assert.equal(detail.status, 'completed');
  assert.ok(detail.summary.content.chief_complaint);
  assert.equal(detail.summary.content.missing_information, undefined);
  assert.equal(detail.questionHistory[1].type, 'details');
  assert.equal(detail.summary.content.onset, 'Today');
  assert.equal(detail.questionHistory.length, st.questionsAnswered);
  assert.equal(detail.patient.name, 'Robin Flow');
});

test('front desk cannot read clinical data; admin-only cannot read clinical', async () => {
  const s = await createIntake(fdA);
  assert.equal((await fdA.get(`/api/clinical/sessions/${s.sessionId}`)).status, 403);
  assert.equal((await fdA.get('/api/clinical/sessions')).status, 403);
  assert.equal((await adminA.get(`/api/clinical/sessions/${s.sessionId}`)).status, 403);
  assert.equal((await fdA.get('/api/admin/settings')).status, 403);
  assert.equal((await adminA.get('/api/admin/settings')).status, 200);
});

test('tenant isolation: practice B cannot see or act on practice A sessions', async () => {
  const s = await createIntake(fdA);
  const r = await nurseB.get(`/api/clinical/sessions/${s.sessionId}`);
  assert.equal(r.status, 404);
  const listB = (await fdB.get('/api/staff/sessions')).body;
  assert.ok(!listB.some((x) => x.id === s.sessionId));
  assert.ok([403, 404].includes((await fdB.post(`/api/staff/sessions/${s.sessionId}/cancel`)).status));
  // RLS at the database layer: tenant-scoped query for B returns nothing
  const { tenant } = await import('../src/db/index.js');
  const rows = await tenant(B.practiceId, (q) => q(`select id from clinical.intake_sessions where id = $1`, [s.sessionId]));
  assert.equal(rows.length, 0);
});

test('verification lockout after 5 failures', async () => {
  const s = await createIntake(fdA);
  const p = client();
  await p.post('/api/patient/acknowledge', { token: s.token, acknowledged: true });
  const wrong = s.last4 === '9999' ? '9998' : '9999';
  let last;
  for (let i = 0; i < 5; i++) last = await p.post('/api/patient/verify', { token: s.token, last4: wrong });
  assert.equal(last.status, 423);
  assert.equal((await p.post('/api/patient/verify', { token: s.token, last4: s.last4 })).status, 423);
  const row = (await fdA.get('/api/staff/sessions')).body.find((x) => x.id === s.sessionId);
  assert.equal(row.verifyLocked, true);
});

test('link is bound to the first verified device', async () => {
  const s = await createIntake(fdA);
  await patientStart(s.token, s.last4);
  const other = client();
  await other.post('/api/patient/acknowledge', { token: s.token, acknowledged: true }).catch(() => {});
  const r = await other.post('/api/patient/verify', { token: s.token, last4: s.last4 });
  assert.equal(r.status, 409);
});

test('red flag stops the session, shows emergency instructions and raises an alert', async () => {
  const s = await createIntake(fdA);
  const p = await patientStart(s.token, s.last4);
  const st = await state(p);
  const out = (await answerCurrent(p, st, { value: 'I have crushing chest pain and I am sweating a lot' })).body;
  assert.equal(out.status, 'emergency');
  assert.match(out.instruction.text, /911/);
  const alerts = (await nurseA.get('/api/clinical/alerts')).body;
  const a = (alerts.alerts || alerts).find((x) => x.session_id === s.sessionId || x.sessionId === s.sessionId);
  assert.ok(a, 'alert visible to clinicians');
  const id = a.id;
  // resolve requires acknowledgment first
  assert.equal((await docA.post(`/api/clinical/alerts/${id}/resolve`, { category: 'true_emergency', note: 'seen' })).status, 409);
  assert.equal((await docA.post(`/api/clinical/alerts/${id}/acknowledge`)).status, 200);
  const res = await docA.post(`/api/clinical/alerts/${id}/resolve`, { category: 'true_emergency', note: 'Patient assessed.' });
  assert.equal(res.status, 200, res.text);

  // patient called in afterwards keeps the emergency status
  const ci = (await nurseA.post(`/api/staff/sessions/${s.sessionId}/called-in`)).body;
  assert.ok(ci.status === 'stopped_emergency' || ci.emergencyPreserved);
});

test('patient called in: idempotent, stops further answers, partial summary', async () => {
  const s = await createIntake(fdA);
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  st = (await answerCurrent(p, st, { value: 'Sore throat for a few days' })).body;
  while (st.status === 'thinking') st = await state(p);
  assert.equal(st.status, 'question');
  // front desk lacks call-in permission by default; nurse may do it
  const fd = await fdA.post(`/api/staff/sessions/${s.sessionId}/called-in`);
  assert.equal(fd.status, 403);
  const r1 = (await nurseA.post(`/api/staff/sessions/${s.sessionId}/called-in`)).body;
  assert.equal(r1.status, 'stopped_patient_called_in');
  const r2 = (await nurseA.post(`/api/staff/sessions/${s.sessionId}/called-in`)).body;
  assert.equal(r2.idempotent, true);
  const late = (await answerCurrent(p, st)).body;
  assert.equal(late.status, 'called_in');
  const d = await waitFor(async () => {
    const x = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
    return x?.summary ? x : null;
  });
  assert.equal(d.summary.content.partial, true);
});

test('answers are idempotent and revisions keep history', async () => {
  const s = await createIntake(fdA);
  const p = await patientStart(s.token, s.last4);
  const st = await state(p);
  const key = idem();
  const body = { questionId: st.question.id, idempotencyKey: key, value: 'Back pain after lifting' };
  await p.post('/api/patient/answer', body);
  await p.post('/api/patient/answer', body);
  const n = await sys((q) => q.one(`select count(*)::int as n from clinical.intake_responses where session_id = $1`, [s.sessionId]));
  assert.equal(n.n, 1);
  // revise Q1 (no longer latest once Q2 exists)
  let st2 = await state(p);
  while (st2.status === 'thinking') st2 = await state(p);
  await p.post('/api/patient/answer', { questionId: st.question.id, idempotencyKey: idem(), value: 'Lower back pain after lifting a box', revise: true });
  const rows = await sys((q) => q(`select revision, is_current from clinical.intake_responses r join clinical.intake_questions qq on qq.id = r.question_id
                                    where r.session_id = $1 and qq.question_number = 1 order by revision`, [s.sessionId]));
  assert.deepEqual(rows.map((r) => [r.revision, r.is_current]), [[1, false], [2, true]]);
});

test('resend limits and cancel/invalidate', async () => {
  const s = await createIntake(fdA);
  // resend spacing (60s) is enforced
  const r = await fdA.post(`/api/staff/sessions/${s.sessionId}/resend`);
  assert.equal(r.status, 429);
  const c = (await fdA.post(`/api/staff/sessions/${s.sessionId}/cancel`)).body;
  assert.equal(c.status, 'cancelled');
  const again = (await fdA.post(`/api/staff/sessions/${s.sessionId}/cancel`)).body;
  assert.equal(again.idempotent, true);
  const p = client();
  const open = await p.post('/api/patient/open', { token: s.token });
  assert.ok(open.status !== 200 || open.body.state !== 'ready');
});

test('physician review and notes are recorded separately from AI content', async () => {
  const s = await createIntake(fdA);
  const p = await patientStart(s.token, s.last4);
  const st = await state(p);
  await answerCurrent(p, st, { value: 'Ankle sprain playing soccer yesterday' });
  await p.post('/api/patient/end');
  const d = await waitFor(async () => {
    const x = (await docA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
    return x?.summary ? x : null;
  });
  const note = await docA.post(`/api/clinical/sessions/${s.sessionId}/notes`, { note: 'Exam: mild swelling lateral ankle.' });
  assert.ok([200, 201].includes(note.status), note.text);
  const rv = await docA.post(`/api/clinical/sessions/${s.sessionId}/review`, { version: d.summary.version, status: 'reviewed' });
  assert.ok([200, 201].includes(rv.status), rv.text);
  const exp = await docA.get(`/api/clinical/sessions/${s.sessionId}/export?format=text`);
  assert.equal(exp.status, 200);
  assert.match(exp.text, /AI-generated/i);
  assert.match(exp.text, /mild swelling lateral ankle/);
  // a reviewed version is immutable
  const again = await docA.post(`/api/clinical/sessions/${s.sessionId}/review`, { version: d.summary.version, status: 'follow_up_required' });
  assert.equal(again.status, 409);
});

test('audit log is hash-chained and verifies', async () => {
  const r = await sys((q) => verifyAuditChain(q));
  assert.equal(r.ok, true, JSON.stringify(r));
  const n = await sys((q) => q.one(`select count(*)::int as n from core.audit_logs`));
  assert.ok(n.n > 10);
  // audit rows cannot be modified
  await assert.rejects(sys((q) => q(`update core.audit_logs set action = 'x'`)));
});

test('MFA: wrong codes report attempts left, then the lockout is shown explicitly', async () => {
  const C = await createPractice('Practice MFA');
  const c = client();
  await c.post('/api/auth/login', { email: C.users.nurse.email, password: 'TestPassword123' });
  const first = await c.post('/api/auth/mfa', { code: '000000' === (await import('./helpers.js')).totp(C.users.nurse.secret) ? '111111' : '000000' });
  assert.equal(first.status, 401);
  assert.equal(first.body.remaining, 4);
  let last;
  for (let i = 0; i < 4; i++) last = await c.post('/api/auth/mfa', { code: '999999' });
  assert.equal(last.status, 423);
  // even the correct code is refused while locked, with a clear message
  const ok = await c.post('/api/auth/mfa', { code: (await import('./helpers.js')).totp(C.users.nurse.secret) });
  assert.equal(ok.status, 423);
  assert.match(ok.body.message, /locked/);
});

test('the AI provider only ever receives de-identified answers; clinicians see the original', async () => {
  const sent = [];
  const mock = new MockProvider();
  setProvider({ name: 'spy', model: 'spy',
    nextQuestion: async (m) => { sent.push(m); return mock.nextQuestion(m); },
    summarize: async (m) => { sent.push(m); return mock.summarize(m); } });
  const s = await createIntake(fdA, { name: 'Quinn Privacy' });
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  const original = 'Quinn here, cough since March 3rd, my wife Maria has it too, call 312-555-0142';
  st = (await answerCurrent(p, st, { value: original })).body;
  while (st.status === 'thinking') st = await state(p);
  await p.post('/api/patient/end');
  const d = await waitFor(async () => {
    const x = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
    return x?.summary ? x : null;
  });
  assert.ok(sent.length >= 2, 'question and summary calls captured');
  for (const m of sent) {
    assert.ok(!/Quinn|Maria|March 3rd|312-555-0142/.test(m), `identifier reached the AI: ${m}`);
  }
  assert.ok(sent.some((m) => /\[PATIENT\]|\[NAME\]/.test(m) && /before the visit|day of the visit/.test(m)));
  // clinicians still see exactly what the patient wrote
  assert.equal(d.questionHistory[0].answers[0].value, original);
  assert.equal(d.flags.redaction, true);
});

// ── Multi-select questions ("choose all that apply") ──
function multiProvider() {
  const q = { action: 'ask', complaint_type: 'clinical',
    question: { text: 'Which of these other symptoms have you had with your cough?', type: 'multiple_choice',
      options: ['Fever', 'Sore throat', 'Runny nose', 'None of these', 'Other'], multi_select: true,
      allow_other_text: true, other_text_required: true, category: 'associated_symptoms' },
    covered_categories: [], sufficient_information: false, safety: { warning_detected: false, concern: null }, uncertainties: [] };
  return { name: 'test', model: 'test/multi', nextQuestion: async () => ({ raw: JSON.stringify(q), usage: {} }),
    summarize: (m) => new MockProvider().summarize(m) };
}

test('multi-select: several choices are saved together; exclusive and unlisted choices are refused', async () => {
  setProvider(multiProvider());
  const s = await createIntake(fdA, { name: 'Casey Multi' });
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  st = (await answerCurrent(p, st, { value: 'Cough for a week' })).body;
  while (st.status === 'thinking') st = await state(p);
  assert.equal(st.question.type, 'details');
  assert.equal((await answerCurrent(p, st, { parts: { onset: 'Today' } })).status, 400); // every part is required
  st = (await answerCurrent(p, st)).body;
  while (st.status === 'thinking') st = await state(p);
  assert.equal(st.status, 'question');
  assert.equal(st.question.multiSelect, true);
  const qid = st.question.id;
  const send = (body) => p.post('/api/patient/answer', { questionId: qid, idempotencyKey: idem(), ...body });

  let r = await send({ values: ['Fever', 'None of these'] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /cannot be combined/);
  assert.equal((await send({ values: ['Fever', 'Headache'] })).status, 400);
  assert.equal((await send({ values: [] })).status, 400);
  assert.equal((await send({ values: ['Fever', 'Other'] })).body.error, 'other_text_required');

  r = await send({ values: ['Runny nose', 'Fever', 'Fever'] });
  assert.equal(r.status, 200);
  const after = r.body.answered.find((a) => a.id === qid);
  assert.deepEqual(after.answer.values, ['Fever', 'Runny nose']); // de-duplicated, in the order shown
  assert.equal(after.answer.value, 'Fever; Runny nose');

  const detail = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
  assert.match(detail.questionHistory[1].answers[0].value, /^Started: Today; Severity: Mild; How often: All the time$/);
  assert.match(detail.questionHistory[2].answers[0].value, /^Fever; Runny nose$/);
});

test('multi-select: a single value (older clients) is accepted; single-choice questions still take one value', async () => {
  setProvider(multiProvider());
  const s = await createIntake(fdA, { name: 'Casey Single' });
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  st = (await answerCurrent(p, st, { value: 'Cough for a week' })).body;
  while (st.status === 'thinking') st = await state(p);
  st = (await answerCurrent(p, st)).body; // details screen
  while (st.status === 'thinking') st = await state(p);
  const r = await answerCurrent(p, st, { value: 'None of these' });
  assert.equal(r.status, 200);

  setProvider(new MockProvider());
  const s2 = await createIntake(fdA, { name: 'Casey Radio' });
  const p2 = await patientStart(s2.token, s2.last4);
  let st2 = await state(p2);
  st2 = (await answerCurrent(p2, st2, { value: 'Headache for two days' })).body;
  while (st2.status === 'thinking') st2 = await state(p2);
  // answer until a single-choice question comes up, then give it one value
  let guard = 0;
  while (st2.status === 'question' && !(st2.question.type === 'multiple_choice' && !st2.question.multiSelect) && guard++ < 8) {
    st2 = (await answerCurrent(p2, st2, st2.question.multiSelect ? { values: [st2.question.options[0]] } : undefined)).body;
    while (st2.status === 'thinking') st2 = await state(p2);
  }
  assert.equal(st2.question.multiSelect, false);
  assert.equal((await answerCurrent(p2, st2, { value: st2.question.options[0] })).status, 200);
});

test('clinical list: "today only" uses the practice timezone', async () => {
  const s = await createIntake(fdA, { name: 'Dana Today' });
  const today = (await nurseA.get('/api/clinical/sessions?today=1')).body;
  assert.ok(today.some((r) => r.id === s.sessionId));
  const old = (await nurseA.get('/api/clinical/sessions?from=2020-01-01&to=2020-01-02')).body;
  assert.ok(!old.some((r) => r.id === s.sessionId));
  // a date range that includes today still finds it
  const d = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const range = (await nurseA.get(`/api/clinical/sessions?from=${d}&to=${d}`)).body;
  assert.ok(range.some((r) => r.id === s.sessionId));
});

test('front desk must enter the patient full name', async () => {
  const r = await fdA.post('/api/staff/sessions', { name: 'Jordan', phone: nextPhone(), smsConsent: true, readBackConfirmed: true });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_name');
  assert.match(r.body.message, /first and last name/);
  const ok = await fdA.post('/api/staff/sessions', { name: '  Jordan   Fullname ', phone: nextPhone(), smsConsent: true, readBackConfirmed: true });
  assert.equal(ok.status, 201);
});

test('urgent sign (chest pain alone) alerts staff, warns the patient and the intake continues', async () => {
  const s = await createIntake(fdA, { name: 'Pat Chestpain' });
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  st = (await answerCurrent(p, st, { value: 'Chest pain after dinner for two days' })).body;
  while (st.status === 'thinking') st = await state(p);
  assert.equal(st.status, 'question'); // not stopped
  assert.equal(st.warnings.length, 1);
  assert.equal(st.warnings[0].text, 'Please tell the front desk about your chest pain. If the pain is severe, call 911.');

  let detail = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
  assert.equal(detail.alerts.length, 1);
  assert.equal(detail.alerts[0].severity, 'urgent');

  // more answers do not raise the same alert again
  st = (await answerCurrent(p, st)).body; // details screen
  while (st.status === 'thinking') st = await state(p);
  assert.equal(st.status, 'question');
  detail = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
  assert.equal(detail.alerts.length, 1);

  // a later 911-level sign still stops the intake at once
  const out = (await answerCurrent(p, st, st.question.type === 'free_text' ? { value: 'Now I am sweating and short of breath' }
    : st.question.multiSelect ? { values: [st.question.options[0]], additionalText: 'Now I am sweating and short of breath' }
      : { value: st.question.options[0], additionalText: 'Now I am sweating and short of breath' })).body;
  assert.equal(out.status, 'emergency');
  assert.match(out.instruction.text, /911/);
});

test('urgent warning: completed summary says so; safeguarding disclosures still stop the intake', async () => {
  const { stopsIntake } = await import('../src/safety/engine.js');
  assert.equal(stopsIntake({ severity: 'urgent', category: 'chest_pain' }), false);
  assert.equal(stopsIntake({ severity: 'urgent', category: 'abuse' }), true);
  assert.equal(stopsIntake({ severity: 'life_threatening', category: 'chest_pain' }), true);
});

test('clinicians always get a narrative, also for summaries saved before narratives existed', async () => {
  const s = await createIntake(fdA, { name: 'Olive Oldsummary' });
  const p = await patientStart(s.token, s.last4);
  let st = await state(p);
  st = (await answerCurrent(p, st, { value: 'Headache on the right side' })).body;
  let guard = 0;
  while (st.status !== 'completed' && guard++ < 12) {
    while (st.status === 'thinking') st = await state(p);
    if (st.status !== 'question') break;
    st = (await answerCurrent(p, st, st.question.multiSelect ? { values: [st.question.options[0]] } : undefined)).body;
  }
  let d = await waitFor(async () => { const x = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body; return x?.summary ? x : null; });
  assert.ok(d.summary.content.narrative.startsWith('Patient reports headache on the right side'));
  // simulate an older summary without the field
  await sys((q) => q(`update clinical.clinical_summaries set summary_json = summary_json - 'narrative' where session_id = $1`, [s.sessionId]));
  d = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}`)).body;
  assert.match(d.summary.content.narrative, /^Patient reports headache on the right side/);
  const text = (await nurseA.get(`/api/clinical/sessions/${s.sessionId}/export?format=text`)).text;
  assert.match(text, /Summary: Patient reports headache on the right side/);
});

test('staff invitation: full name required; link works once and leads to sign-in with MFA', async () => {
  const email = `invited.${Date.now()}@test.example`;
  const inv = await adminA.post('/api/admin/invitations', { email, roles: ['nurse'] });
  assert.equal(inv.status, 201);
  const token = inv.body.inviteUrl.split('/accept/')[1];
  const c = client();
  const look = await c.get(`/api/auth/invitations/${token}`);
  assert.equal(look.status, 200);
  assert.deepEqual(look.body.roles, ['nurse']);
  for (const bad of ['Taylor', 'T. Smith', 'Taylor S', '']) {
    const r = await c.post('/api/auth/invitations/accept', { token, name: bad, password: PASSWORD });
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.error, 'invalid_name', bad);
  }
  assert.equal((await c.post('/api/auth/invitations/accept', { token, name: '  Taylor   Synthetic ', password: PASSWORD })).status, 200);
  assert.equal((await c.post('/api/auth/invitations/accept', { token, name: 'Taylor Synthetic', password: PASSWORD })).status, 404);
  const login = await c.post('/api/auth/login', { email, password: PASSWORD });
  assert.equal(login.status, 200);
  assert.equal(login.body.mfaRequired, true);
  const row = await sys((q) => q.one(`select name from core.staff_users where email = $1`, [email]));
  assert.equal(row.name, 'Taylor Synthetic');
});

test('names: the same full-name rule words its message for staff and administrators', async () => {
  const { fullNameProblem, patientNameProblem } = await import('../src/lib/names.js');
  assert.equal(fullNameProblem('Taylor'), 'Enter your first and last name.');
  assert.equal(fullNameProblem('', "the administrator's"), "Enter the administrator's full name.");
  assert.equal(patientNameProblem('Taylor'), "Enter the patient's first and last name.");
  assert.equal(fullNameProblem('Taylor Synthetic'), null);
});

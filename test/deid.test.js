// De-identification before AI calls. Synthetic text only.
process.env.NODE_ENV = 'test';
const { test } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const http = await import('node:http');
const { deidentify, deidentifyForAi, DeidUnavailableError } = await import('../src/lib/deid.js');
const { config } = await import('../src/config.js');
const { CORPUS, REF } = await import('./fixtures/deid-corpus.js');
const { HOLDOUT, CLEAN } = await import('./fixtures/deid-holdout.js');
const { decideNext } = await import('../src/ai/engine.js');
const { generateSummary } = await import('../src/ai/summary.js');
const { setProvider } = await import('../src/ai/provider.js');

function score(cases) {
  let ids = 0, caught = 0, keeps = 0, kept = 0;
  const misses = [];
  for (const c of cases) {
    const out = deidentify(c.text, REF).text;
    for (const s of c.remove) { ids++; if (!out.includes(s)) caught++; else misses.push(`leaked "${s}" in: ${out}`); }
    for (const s of c.keep) { keeps++; if (out.includes(s)) kept++; else misses.push(`lost "${s}" in: ${out}`); }
  }
  return { ids, caught, keeps, kept, misses };
}

test('labeled corpus: every identifier removed, every clinical phrase kept', () => {
  const r = score(CORPUS);
  assert.deepEqual(r.misses, []);
  assert.equal(r.caught, r.ids);
});

test('held-out corpus: identifiers removed and clinical meaning kept', () => {
  const r = score(HOLDOUT);
  assert.equal(r.kept, r.keeps, r.misses.join('\n'));
  assert.ok(r.caught / r.ids >= 0.95, `catch rate ${r.caught}/${r.ids}\n${r.misses.join('\n')}`);
});

test('ordinary clinical answers pass through unchanged', () => {
  for (const t of CLEAN) assert.equal(deidentify(t, REF).text, t);
});

test('dates become time relative to the visit (year inferred, pain scores untouched)', () => {
  const ctx = { referenceDate: new Date('2026-01-05T15:00:00Z'), timezone: 'America/New_York' };
  assert.equal(deidentify('since Dec 30', ctx).text, 'since [6 days before the visit]'); // previous year inferred
  assert.equal(deidentify('pain 9/10', ctx).text, 'pain 9/10');
  assert.equal(deidentify('appointment on January 12', ctx).text, 'appointment on [7 days after the visit]');
  assert.match(deidentify('I had it in 2019', ctx).text, /2019/); // years are allowed
});

test('ages over 89 are capped; younger ages kept', () => {
  assert.match(deidentify('I am 93', REF).text, /90 or older/);
  assert.match(deidentify('My mother is 95 and confused', REF).text, /90 or older/);
  assert.match(deidentify('I am 34', REF).text, /I am 34/);
  assert.match(deidentify('temperature is 101', REF).text, /101/);
});

// ── Optional NER pass (mock Presidio-compatible service) ──
async function withNer(handler, fn) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => handler(req, res, body ? JSON.parse(body) : {}));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const prev = { ...config.deid };
  config.deid.nerUrl = `http://127.0.0.1:${server.address().port}`;
  try { await fn(); } finally { Object.assign(config.deid, prev); await new Promise((r) => server.close(r)); }
}

test('NER pass replaces model-detected names/places but keeps states and placeholders', async () => {
  await withNer((req, res, body) => {
    assert.equal(req.url, '/analyze');
    const t = body.text;
    const find = (s, type) => ({ entity_type: type, start: t.indexOf(s), end: t.indexOf(s) + s.length, score: 0.9 });
    const out = [];
    if (t.includes('Uber')) out.push(find('Uber', 'ORGANIZATION'));
    if (t.includes('Ohio')) out.push(find('Ohio', 'LOCATION'));
    if (t.includes('Zed')) out.push(find('Zed', 'PERSON'));
    out.push({ entity_type: 'DATE_TIME', start: 0, end: 3, score: 0.9 }); // ignored: dates handled by the rules
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(out));
  }, async () => {
    const r = await deidentifyForAi('I drive for Uber in Ohio with my pal Zed since March 3rd', REF);
    assert.ok(!/Uber|Zed/.test(r.text), r.text);
    assert.match(r.text, /Ohio/);
    assert.match(r.text, /\[8 days before the visit\]/);
    assert.ok(r.kinds.ner_person >= 1);
  });
});

test('NER required but unavailable: de-identification refuses rather than sending rules-only text', async () => {
  await withNer((req, res) => { res.statusCode = 500; res.end('down'); }, async () => {
    await assert.rejects(deidentifyForAi('my friend Zed', REF), DeidUnavailableError);
    config.deid.nerRequired = false;
    const r = await deidentifyForAi('my friend Sarah', REF); // optional mode falls back to the rules
    assert.match(r.text, /\[NAME\]/);
  });
});

test('when de-identification is blocked, no AI call is made (fallback question / template summary)', async () => {
  let calls = 0;
  setProvider({ name: 'spy', model: 'spy', nextQuestion: async () => { calls++; return { raw: '{}' }; }, summarize: async () => { calls++; return { raw: '{}' }; } });
  const history = [{ n: 1, responseId: 'r1', question: 'What brings you in today?', category: 'reason_for_visit', answer: 'Cough', declined: false }];
  let q = await decideNext({ sessionRef: 's', questionsAnswered: 1, history, aiBlocked: 'deid_unavailable' });
  assert.equal(q.decision.source, 'fixed'); // the details screen needs no AI
  assert.equal(q.incidents[0].kind, 'deid_unavailable');
  history.push({ n: 2, responseId: 'r2', question: 'A few quick details about this problem', category: 'details', answer: 'Started: Today; Severity: Mild; How often: All the time', declined: false });
  q = await decideNext({ sessionRef: 's', questionsAnswered: 2, history, aiBlocked: 'deid_unavailable' });
  assert.equal(q.decision.source, 'fallback');
  const s = await generateSummary({ sessionRef: 's', outcome: 'completed', partial: false, emergency: false, history, aiBlocked: 'deid_unavailable' });
  assert.equal(s.isFallback, true);
  assert.equal(calls, 0);
});

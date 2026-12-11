// OpenAI and Gemini adapters, exercised against a fake fetch (no network).
process.env.NODE_ENV = 'test';
const { test } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { OpenAIProvider, GeminiProvider, AiUnavailableError, setProvider, createProvider } = await import('../src/ai/provider.js');
const { toGeminiSchema } = await import('../src/ai/providers-http.js');
const { AI_QUESTION_WIRE } = await import('../src/ai/schemas.js');
const { decideNext } = await import('../src/ai/engine.js');
const { generateSummary } = await import('../src/ai/summary.js');

const QUESTION = {
  action: 'ask', complaint_type: 'clinical',
  question: { text: 'How long does each headache last?', type: 'multiple_choice', options: ['Minutes', 'Hours', 'Days', 'Not sure'],
    allow_other_text: true, other_text_required: false, category: 'duration' },
  covered_categories: [], sufficient_information: false, safety: { warning_detected: false, concern: null }, uncertainties: [],
};

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status || 200 });
  };
  fn.calls = calls;
  return fn;
}

const openaiOk = (content, extra = {}) => ({ body: {
  model: 'test-openai-model-2026', usage: { prompt_tokens: 120, completion_tokens: 40 },
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content, refusal: null, ...extra } }] } });
const geminiOk = (text, finishReason = 'STOP') => ({ body: {
  modelVersion: 'test-gemini-model-2026', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 30 },
  candidates: [{ finishReason, content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text }] } }] } });

const hist = [{ n: 1, question: 'What brings you in today?', category: 'reason_for_visit', answer: 'Headache for [3 days before the visit]', declined: false },
  { n: 2, question: 'A few quick details about this problem', category: 'details', answer: 'Started: 1-3 days ago; Severity: Moderate; How often: All the time', declined: false }];

test('openai: request shape (auth, strict json_schema, system + user) and parsed result', async () => {
  const f = fakeFetch([openaiOk(JSON.stringify(QUESTION))]);
  const p = new OpenAIProvider({ apiKey: 'sk-test', model: 'test-openai-model', baseUrl: 'https://openai.example/v1/', fetchImpl: f });
  const r = await p.nextQuestion('hello');
  assert.equal(f.calls[0].url, 'https://openai.example/v1/chat/completions');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer sk-test');
  const b = f.calls[0].body;
  assert.equal(b.model, 'test-openai-model');
  assert.equal(b.messages[0].role, 'system');
  assert.equal(b.messages[1].content, 'hello');
  assert.equal(b.response_format.type, 'json_schema');
  assert.equal(b.response_format.json_schema.strict, true);
  assert.deepEqual(b.response_format.json_schema.schema, AI_QUESTION_WIRE);
  assert.equal(b.store, false);
  assert.deepEqual(JSON.parse(r.raw), QUESTION);
  assert.deepEqual(r.usage, { input_tokens: 120, output_tokens: 40 });
  assert.equal(r.model, 'test-openai-model-2026');
});

test('openai: refusal, truncation, retry on 5xx, no retry on 401', async () => {
  let p = new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([openaiOk(null, { refusal: 'no' })]) });
  assert.equal((await p.summarize('x')).error, 'refusal');

  const trunc = openaiOk('{"a":'); trunc.body.choices[0].finish_reason = 'length';
  p = new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([trunc]) });
  assert.equal((await p.summarize('x')).error, 'max_tokens');

  let f = fakeFetch([{ status: 503, body: 'busy' }, openaiOk(JSON.stringify(QUESTION))]);
  p = new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: f });
  assert.ok((await p.nextQuestion('x')).raw);
  assert.equal(f.calls.length, 2);

  f = fakeFetch([{ status: 401, body: '{"error":"bad key"}' }]);
  p = new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: f });
  await assert.rejects(p.nextQuestion('x'), AiUnavailableError);
  assert.equal(f.calls.length, 1);

  f = fakeFetch([new TypeError('fetch failed')]);
  p = new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: f });
  await assert.rejects(p.nextQuestion('x'), AiUnavailableError);
});

test('openai/gemini: key and model are required', () => {
  assert.throws(() => new OpenAIProvider({ apiKey: null, model: 'm' }), /OPENAI_API_KEY/);
  assert.throws(() => new OpenAIProvider({ apiKey: 'k', model: null }), /AI_MODEL/);
  assert.throws(() => new GeminiProvider({ apiKey: null, model: 'm' }), /GEMINI_API_KEY/);
  assert.throws(() => new GeminiProvider({ apiKey: 'k', model: null }), /AI_MODEL/);
  assert.throws(() => createProvider('nope'), /Unknown AI_PROVIDER/);
});

test('gemini: request shape (key header, system instruction, JSON schema) and parsed result', async () => {
  const f = fakeFetch([geminiOk(JSON.stringify(QUESTION))]);
  const p = new GeminiProvider({ apiKey: 'g-test', model: 'test-gemini-model', baseUrl: 'https://gemini.example/v1beta', fetchImpl: f });
  const r = await p.nextQuestion('hello');
  assert.equal(f.calls[0].url, 'https://gemini.example/v1beta/models/test-gemini-model:generateContent');
  assert.equal(f.calls[0].init.headers['x-goog-api-key'], 'g-test');
  assert.ok(!f.calls[0].url.includes('g-test'), 'API key must not be in the URL');
  const b = f.calls[0].body;
  assert.ok(b.systemInstruction.parts[0].text.length > 50);
  assert.equal(b.contents[0].parts[0].text, 'hello');
  assert.equal(b.generationConfig.responseMimeType, 'application/json');
  assert.ok(!JSON.stringify(b.generationConfig.responseJsonSchema).includes('additionalProperties'));
  assert.deepEqual(JSON.parse(r.raw), QUESTION, 'thought parts are skipped');
  assert.deepEqual(r.usage, { input_tokens: 100, output_tokens: 30 });
  assert.equal(r.model, 'test-gemini-model-2026');
});

test('gemini: safety block, prompt block and max tokens map to errors', async () => {
  let p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([geminiOk('', 'SAFETY')]) });
  assert.equal((await p.summarize('x')).error, 'refusal');
  p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([{ body: { promptFeedback: { blockReason: 'OTHER' } } }]) });
  assert.equal((await p.summarize('x')).error, 'refusal');
  p = new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([geminiOk('{', 'MAX_TOKENS')]) });
  assert.equal((await p.summarize('x')).error, 'max_tokens');
});

test('toGeminiSchema keeps structure, enums and anyOf', () => {
  const g = toGeminiSchema(AI_QUESTION_WIRE);
  assert.deepEqual(g.required, AI_QUESTION_WIRE.required);
  assert.deepEqual(g.properties.action.enum, ['ask', 'complete']);
  assert.equal(g.properties.question.anyOf.length, 2);
});

test('engine works end to end with OpenAI and Gemini adapters (and falls back on outage)', async () => {
  setProvider(new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([openaiOk(JSON.stringify(QUESTION))]) }));
  let r = await decideNext({ sessionRef: 's', questionsAnswered: 2, history: hist });
  assert.equal(r.decision.source, 'ai');
  assert.equal(r.decision.question.text, QUESTION.question.text);
  assert.equal(r.interactions[0].model, 'test-openai-model-2026');

  setProvider(new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([geminiOk(JSON.stringify(QUESTION))]) }));
  r = await decideNext({ sessionRef: 's', questionsAnswered: 2, history: hist });
  assert.equal(r.decision.source, 'ai');

  setProvider(new GeminiProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([{ status: 500, body: 'down' }]) }));
  r = await decideNext({ sessionRef: 's', questionsAnswered: 2, history: hist });
  assert.equal(r.decision.source, 'fallback');

  setProvider(new OpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch([{ status: 500, body: 'down' }]) }));
  const s = await generateSummary({ sessionRef: 's', outcome: 'completed', partial: false, emergency: false, history: hist });
  assert.equal(s.isFallback, true, 'template summary produced on outage');
  setProvider(null);
});

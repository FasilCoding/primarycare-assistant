// Checks the configured AI provider with synthetic data only (no patient data).
//   npm run ai:check            one test question through the real engine
//   npm run ai:check -- models  list the models your key can use (Gemini / OpenAI)
import { config } from '../src/config.js';

const mode = process.argv[2] || 'test';
const { provider, model } = config.ai;
console.log(`AI provider: ${provider}   model: ${model || '(AI_MODEL not set)'}`);

async function listModels() {
  if (provider === 'gemini') {
    if (!config.ai.gemini.apiKey) throw new Error('Set GEMINI_API_KEY in .env first.');
    const out = [];
    let pageToken = '';
    do {
      const url = `${config.ai.gemini.baseUrl}/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(url, { headers: { 'x-goog-api-key': config.ai.gemini.apiKey } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${body?.error?.message || ''}`);
      for (const m of body.models || []) {
        if ((m.supportedGenerationMethods || []).includes('generateContent')) out.push([m.name.replace(/^models\//, ''), m.displayName || '']);
      }
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    console.log('\nModels that support generateContent (use the left column as AI_MODEL):');
    for (const [id, name] of out) console.log(`  ${id.padEnd(40)} ${name}`);
    return;
  }
  if (provider === 'openai') {
    if (!config.ai.openai.apiKey) throw new Error('Set OPENAI_API_KEY in .env first.');
    const res = await fetch(`${config.ai.openai.baseUrl}/models`, { headers: { authorization: `Bearer ${config.ai.openai.apiKey}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${body?.error?.message || ''}`);
    console.log('\nModels:');
    for (const m of (body.data || []).map((x) => x.id).sort()) console.log(`  ${m}`);
    return;
  }
  console.log('Model listing is available for gemini and openai.');
}

async function testQuestion() {
  const { decideNext } = await import('../src/ai/engine.js');
  // Synthetic, already de-identified history.
  const history = [{ n: 1, question: 'What brings you in today?', category: 'reason_for_visit',
    answer: 'Sore throat and mild fever since [3 days before the visit]', declined: false }];
  const started = Date.now();
  // The fixed details screen (no AI) follows question 1, so start after it to exercise the model.
  history.push({ n: 2, question: 'A few quick details about this problem', category: 'details',
    answer: 'Started: 1-3 days ago; Severity: Moderate; How often: It comes and goes', declined: false });
  const { decision, interactions, incidents } = await decideNext({ sessionRef: 'ai-check', questionsAnswered: 2, history });
  const last = interactions[interactions.length - 1];
  console.log(`\nResult source: ${decision.source}  (${Date.now() - started} ms, ${interactions.length} call(s))`);
  if (decision.question) console.log(`Question: ${decision.question.text}${decision.question.options?.length ? `\nOptions:  ${decision.question.options.join(' | ')}` : ''}`);
  if (last) console.log(`Model reported: ${last.model}   tokens in/out: ${last.usage?.input_tokens ?? '?'}/${last.usage?.output_tokens ?? '?'}`);
  for (const i of interactions) if (i.validationStatus !== 'valid') console.log(`  attempt: ${i.validationStatus} ${i.errors?.join('; ') || ''}`);
  if (incidents.length) console.log('Incidents:', incidents.map((i) => i.kind).join(', '));
  if (decision.source !== 'ai') {
    // Show the provider's own error message (the engine records only a category).
    try {
      const { getProvider } = await import('../src/ai/provider.js');
      const r = await getProvider().nextQuestion('Synthetic connection test. Reply with any valid question.');
      if (r.error) console.log(`Provider response: ${r.error}`);
    } catch (e) {
      console.log(`Provider error: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}`);
    }
    console.log('\nThe AI was not used (fallback question). Check the key, AI_MODEL, and the error above.');
    process.exitCode = 1;
  } else {
    console.log('\nOK: the provider answered and passed all local checks.');
  }
}

try {
  if (mode === 'models') await listModels();
  else await testQuestion();
} catch (e) {
  console.error(`\n${e.message}`);
  process.exitCode = 1;
}

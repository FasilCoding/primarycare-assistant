// AI provider adapters (§8.10). The model receives only pseudonymous,
// redacted clinical context — never direct identifiers (§14.1).
//
//  - AnthropicProvider: Claude via the official SDK with structured JSON output.
//  - OpenAIProvider / GeminiProvider: see providers-http.js.
//  - MockProvider: deterministic, offline. For development, demos with synthetic
//    data, tests and as a documented outage stand-in. NOT clinically validated.
import { config } from '../config.js';
import { AI_QUESTION_WIRE, AI_SUMMARY_WIRE } from './schemas.js';
import { QUESTION_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from './prompt.js';
import { AiUnavailableError, OpenAIProvider, GeminiProvider } from './providers-http.js';

export { AiUnavailableError, OpenAIProvider, GeminiProvider };

class AnthropicProvider {
  constructor() {
    this.name = 'anthropic';
    this.model = config.ai.model;
    this.client = null;
  }

  async getClient() {
    if (!this.client) {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      // Credentials resolve from ANTHROPIC_API_KEY or an `ant auth login` profile.
      this.client = new Anthropic({ timeout: config.ai.timeoutMs, maxRetries: 1 });
    }
    return this.client;
  }

  async call(system, user, schema) {
    const client = await this.getClient();
    let res;
    try {
      res = await client.beta.messages.create({
        model: this.model,
        max_tokens: 4096,
        system,
        messages: [{ role: 'user', content: user }],
        output_config: { effort: config.ai.effort, format: { type: 'json_schema', schema } },
        // Server-side refusal fallback: on a policy decline the API re-runs the request on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (e) {
      throw new AiUnavailableError(`${e?.constructor?.name || 'Error'}: ${String(e?.message || '').slice(0, 200)}`);
    }
    const usage = { input_tokens: res.usage?.input_tokens ?? null, output_tokens: res.usage?.output_tokens ?? null };
    if (res.stop_reason === 'refusal') return { raw: null, error: 'refusal', usage, model: res.model };
    if (res.stop_reason === 'max_tokens') return { raw: null, error: 'max_tokens', usage, model: res.model };
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { raw: text, usage, model: res.model || this.model };
  }

  nextQuestion(userMessage) {
    return this.call(QUESTION_SYSTEM_PROMPT, userMessage, AI_QUESTION_WIRE);
  }

  summarize(userMessage) {
    return this.call(SUMMARY_SYSTEM_PROMPT, userMessage, AI_SUMMARY_WIRE);
  }
}

// ── Deterministic mock ──
const MOCK_PLAN = [
  { category: 'onset', text: 'When did your {topic} start?', type: 'multiple_choice',
    options: ['Today', '1-3 days ago', '4-7 days ago', '1-4 weeks ago', 'More than a month ago', 'Not sure'] },
  { category: 'severity', text: 'How would you rate your {topic} at its worst?', type: 'multiple_choice',
    options: ['Mild (1-3)', 'Moderate (4-6)', 'Severe (7-10)', 'Not sure'] },
  { category: 'location', text: 'Where exactly do you feel your {topic}?', type: 'free_text', options: [] },
  { category: 'associated_symptoms', text: 'Which of these other symptoms have you had with your {topic}?', type: 'multiple_choice',
    options: ['Fever', 'Nausea', 'Tiredness', 'Dizziness', 'None of these', 'Other', 'Not sure'] },
  { category: 'modifying_factors', text: 'What, if anything, makes your {topic} worse?', type: 'multiple_choice',
    options: ['Moving or being active', 'Eating', 'Lying down', 'Nothing I have noticed', 'Other', 'Not sure'] },
  { category: 'progression', text: 'Since it began, has your {topic} been getting better, worse, or staying the same?', type: 'multiple_choice',
    options: ['Better', 'Worse', 'About the same', 'Comes and goes', 'Not sure'] },
  { category: 'prior_actions', text: 'What have you tried so far for your {topic}?', type: 'multiple_choice',
    options: ['Nothing yet', 'Over-the-counter medicine', 'Rest', 'Ice or heat', 'Other'] },
  { category: 'functional_impact', text: 'How much does your {topic} affect your daily activities?', type: 'multiple_choice',
    options: ['Not at all', 'A little', 'A lot', 'Cannot do usual activities', 'Not sure'] },
];

const TOPICS = [
  [/headache|migraine|head (?:hurts|pain)/i, 'headache'], [/cough/i, 'cough'], [/back/i, 'back pain'],
  [/throat/i, 'sore throat'], [/stomach|belly|abdom/i, 'stomach symptoms'], [/rash|itch|skin/i, 'skin symptoms'],
  [/knee|ankle|shoulder|wrist|hip|joint/i, 'joint pain'], [/ear/i, 'ear symptoms'], [/dizz/i, 'dizziness'],
  [/tired|fatigue/i, 'tiredness'], [/fever/i, 'fever'],
];

function topicOf(text) {
  for (const [re, t] of TOPICS) if (re.test(text || '')) return t;
  return 'symptoms';
}

class MockProvider {
  constructor() {
    this.name = 'mock';
    this.model = 'mock/deterministic-v1';
  }

  async nextQuestion(userMessage) {
    const answered = Number(/Questions answered so far[^:]*: (\d+)/.exec(userMessage)?.[1] || 1);
    const covered = new Set([...userMessage.matchAll(/^Q\d+ \[([a-z_, ]+)\]/gm)].flatMap((m) => m[1].split(', ')));
    const complaint = /^A1: (.*)$/m.exec(userMessage)?.[1] || '';
    const administrative = /\b(?:form|paperwork|note for work|refill|physical form|letter)\b/i.test(complaint)
      && !/\b(?:pain|hurt|sick|fever|cough|ache)\b/i.test(complaint);
    const mustAsk = /You must set action to "ask"/.test(userMessage);
    const next = MOCK_PLAN.find((p) => !covered.has(p.category));
    const followUps = answered - 1;
    const done = !mustAsk && (administrative || followUps >= 5 || !next);
    const out = done
      ? { action: 'complete', complaint_type: administrative ? 'administrative' : 'clinical', question: null,
        covered_categories: [...covered].filter((c) => c !== 'reason_for_visit'), sufficient_information: true, open_questions: [],
        safety: { warning_detected: false, concern: null }, uncertainties: [] }
      : { action: 'ask', complaint_type: 'clinical',
        question: { text: next.text.replace('{topic}', topicOf(complaint)), type: next.type, options: next.options,
          multi_select: ['associated_symptoms', 'modifying_factors', 'prior_actions'].includes(next.category),
          allow_other_text: next.type === 'multiple_choice', other_text_required: next.options.includes('Other'), category: next.category },
        covered_categories: [...covered].filter((c) => c !== 'reason_for_visit'), sufficient_information: false, open_questions: [],
        safety: { warning_detected: false, concern: null }, uncertainties: [] };
    return { raw: JSON.stringify(out), usage: { input_tokens: 0, output_tokens: 0 }, model: this.model };
  }

  async summarize(userMessage) {
    // Build a grounded summary straight from the answers (no inference).
    const rows = [...userMessage.matchAll(/^\[(ans_\d+)\] Q(\d+) \(([a-z_, ]+)\): (.*)\n\[\1\] Answer: (.*)$/gm)]
      .map((m) => ({ ref: m[1], category: m[3], question: m[4], answer: m[5] }));
    const byCat = (c) => rows.find((r) => r.category === c);
    const detail = (c) => {
      const d = rows.find((r) => r.category.includes('onset') && r.category.includes('severity'));
      const short = { onset: 'Started', severity: 'Severity', frequency: 'How often' }[c];
      const m = d && short && new RegExp(`(?:^|; )${short}: ([^;]+)`).exec(d.answer);
      return m && !/^not sure$/i.test(m[1]) ? m[1] : null;
    };
    const val = (c) => { const r = byCat(c); return r && !r.answer.startsWith('(Prefer') ? r.answer : detail(c); };
    const first = rows[0];
    const prov = rows.map((r) => ({ field: r.category === 'reason_for_visit' ? 'chief_complaint' : r.category, answer_ids: [r.ref] }));
    const assoc = val('associated_symptoms');
    const out = {
      narrative: '', // left empty: the backend composes one from the fields
      chief_complaint: first ? `Patient reports: ${first.answer}` : null,
      symptom_description: first ? first.answer : null,
      onset: val('onset'), duration: val('duration'), severity: val('severity'), location: val('location'),
      associated_symptoms: assoc && !/none/i.test(assoc) ? [assoc] : [],
      positive_findings: assoc && !/none/i.test(assoc) ? [assoc] : [],
      negative_findings: assoc && /none/i.test(assoc) ? ['Denies the listed associated symptoms'] : [],
      modifying_factors: val('modifying_factors') ? [val('modifying_factors')] : [],
      relevant_history: val('prior_episodes') ? [val('prior_episodes')] : [],
      prior_actions: val('prior_actions') ? [val('prior_actions')] : [],
      functional_impact: val('functional_impact'),
      uncertainties: [],
      suggested_discussion_points: ['Confirm history details with the patient.'],
      provenance: prov,
    };
    return { raw: JSON.stringify(out), usage: { input_tokens: 0, output_tokens: 0 }, model: this.model };
  }
}

let provider = null;

export function getProvider() {
  if (!provider) provider = createProvider(config.ai.provider);
  return provider;
}

export function createProvider(name) {
  switch (name) {
    case 'anthropic': return new AnthropicProvider();
    case 'openai': return new OpenAIProvider();
    case 'gemini': return new GeminiProvider();
    case 'mock': return new MockProvider();
    default: throw new Error(`Unknown AI_PROVIDER "${name}" (expected anthropic, openai, gemini or mock)`);
  }
}

/** Test hook: inject a provider implementing nextQuestion/summarize. */
export function setProvider(p) { provider = p; }
export { MockProvider };

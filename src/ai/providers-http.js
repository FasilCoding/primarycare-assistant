// OpenAI and Google Gemini adapters (§8.10). Both use plain HTTPS (no extra SDK
// dependency) and ask the model for JSON that matches the same wire schemas the
// Claude adapter uses. The engine still validates every response locally (Ajv,
// safety rules, leak checks), so a provider-side schema gap can never bypass them.
//
// Every adapter returns { raw, usage, model } or { raw: null, error, usage, model }
// and throws AiUnavailableError on transport/API failures, so the engine's
// fallback questions and template summaries work the same for every provider.
import { config } from '../config.js';
import { AI_QUESTION_WIRE, AI_SUMMARY_WIRE } from './schemas.js';
import { QUESTION_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from './prompt.js';

export class AiUnavailableError extends Error {}

const MAX_OUTPUT_TOKENS = 4096;
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

async function postJson(fetchImpl, url, headers, body, { timeoutMs, retries = 1, label }) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      lastErr = new AiUnavailableError(`${label} request failed: ${String(e?.message || e).slice(0, 200)}`);
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      try { return JSON.parse(text); } catch { throw new AiUnavailableError(`${label} returned non-JSON body`); }
    }
    // Never echo request content; the error body from the provider is safe to truncate into logs.
    lastErr = new AiUnavailableError(`${label} HTTP ${res.status}: ${text.slice(0, 200)}`);
    if (!RETRYABLE.has(res.status)) break;
  }
  throw lastErr;
}

// ── OpenAI (Chat Completions + Structured Outputs) ──
// OPENAI_BASE_URL also lets this talk to Azure OpenAI or other OpenAI-compatible
// servers (including self-hosted models), as long as they support json_schema output.
export class OpenAIProvider {
  constructor({ apiKey = config.ai.openai.apiKey, baseUrl = config.ai.openai.baseUrl, model = config.ai.model,
    fetchImpl = globalThis.fetch } = {}) {
    if (!apiKey) throw new Error('OPENAI_API_KEY is required when AI_PROVIDER=openai');
    if (!model) throw new Error('AI_MODEL is required when AI_PROVIDER=openai');
    this.name = 'openai';
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async call(system, user, schema, schemaName) {
    const res = await postJson(this.fetch, `${this.baseUrl}/chat/completions`,
      { authorization: `Bearer ${this.apiKey}` },
      {
        model: this.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        store: false,
      },
      { timeoutMs: config.ai.timeoutMs, label: 'OpenAI' });
    const usage = { input_tokens: res.usage?.prompt_tokens ?? null, output_tokens: res.usage?.completion_tokens ?? null };
    const model = res.model || this.model;
    const choice = res.choices?.[0];
    if (!choice) throw new AiUnavailableError('OpenAI returned no choices');
    if (choice.message?.refusal) return { raw: null, error: 'refusal', usage, model };
    if (choice.finish_reason === 'length') return { raw: null, error: 'max_tokens', usage, model };
    if (choice.finish_reason === 'content_filter') return { raw: null, error: 'refusal', usage, model };
    return { raw: choice.message?.content ?? '', usage, model };
  }

  nextQuestion(userMessage) { return this.call(QUESTION_SYSTEM_PROMPT, userMessage, AI_QUESTION_WIRE, 'intake_question'); }
  summarize(userMessage) { return this.call(SUMMARY_SYSTEM_PROMPT, userMessage, AI_SUMMARY_WIRE, 'clinical_summary'); }
}

// ── Google Gemini (generateContent + responseJsonSchema) ──
// Gemini accepts a subset of JSON Schema; unsupported keywords can be ignored
// silently, so we drop `additionalProperties` (local Ajv validation enforces it).
export function toGeminiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties') continue;
    out[k] = toGeminiSchema(v);
  }
  return out;
}

const GEMINI_BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);

export class GeminiProvider {
  constructor({ apiKey = config.ai.gemini.apiKey, baseUrl = config.ai.gemini.baseUrl, model = config.ai.model,
    fetchImpl = globalThis.fetch } = {}) {
    if (!apiKey) throw new Error('GEMINI_API_KEY is required when AI_PROVIDER=gemini');
    if (!model) throw new Error('AI_MODEL is required when AI_PROVIDER=gemini');
    this.name = 'gemini';
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async call(system, user, schema) {
    const res = await postJson(this.fetch,
      `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: toGeminiSchema(schema),
          maxOutputTokens: MAX_OUTPUT_TOKENS,
        },
      },
      { timeoutMs: config.ai.timeoutMs, label: 'Gemini' });
    const meta = res.usageMetadata || {};
    const usage = { input_tokens: meta.promptTokenCount ?? null, output_tokens: meta.candidatesTokenCount ?? null };
    const model = res.modelVersion || this.model;
    if (res.promptFeedback?.blockReason) return { raw: null, error: 'refusal', usage, model };
    const cand = res.candidates?.[0];
    if (!cand) throw new AiUnavailableError('Gemini returned no candidates');
    if (cand.finishReason === 'MAX_TOKENS') return { raw: null, error: 'max_tokens', usage, model };
    if (GEMINI_BLOCKED.has(cand.finishReason)) return { raw: null, error: 'refusal', usage, model };
    // Skip "thought" parts some models return alongside the answer.
    const text = (cand.content?.parts || []).filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
    return { raw: text, usage, model };
  }

  nextQuestion(userMessage) { return this.call(QUESTION_SYSTEM_PROMPT, userMessage, AI_QUESTION_WIRE); }
  summarize(userMessage) { return this.call(SUMMARY_SYSTEM_PROMPT, userMessage, AI_SUMMARY_WIRE); }
}

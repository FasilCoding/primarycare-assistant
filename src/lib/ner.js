// Optional second de-identification pass using a self-hosted NER model.
//
// Runs AFTER the deterministic rules in deid.js to catch names, places and
// organisations the rules cannot know (e.g. "drive for Uber", "Cozumel").
// The model must run on infrastructure you control so raw text never leaves it.
//
// Supported out of the box: Microsoft Presidio Analyzer REST API
//   docker run -d -p 5002:3000 mcr.microsoft.com/presidio-analyzer:latest
//   DEID_NER_URL=http://localhost:5002
// Presidio can be configured with a clinical de-identification transformer model
// instead of its default spaCy model (see README → De-identification).
//
// If DEID_NER_URL is set and the service fails, the AI call is skipped by default
// (DEID_NER_REQUIRED=true): the app uses its clinician-approved fallback questions
// and template summary instead of sending text that only had the rules applied.
import { config } from '../config.js';

export class DeidUnavailableError extends Error {}

const ENTITY_MAP = {
  PERSON: '[NAME]', LOCATION: '[LOCATION]', GPE: '[LOCATION]', LOC: '[LOCATION]', ORGANIZATION: '[ORGANIZATION]', ORG: '[ORGANIZATION]',
  EMAIL_ADDRESS: '[EMAIL]', PHONE_NUMBER: '[PHONE]', US_SSN: '[ID NUMBER]', US_DRIVER_LICENSE: '[ID NUMBER]', US_PASSPORT: '[ID NUMBER]',
  US_BANK_NUMBER: '[ID NUMBER]', US_ITIN: '[ID NUMBER]', CREDIT_CARD: '[NUMBER]', IBAN_CODE: '[NUMBER]', IP_ADDRESS: '[IP ADDRESS]',
  URL: '[URL]', MEDICAL_LICENSE: '[ID NUMBER]',
  // Clinical de-identification models (i2b2-style labels)
  PATIENT: '[NAME]', STAFF: '[CLINICIAN NAME]', DOCTOR: '[CLINICIAN NAME]', HOSPITAL: '[HEALTHCARE FACILITY]', HOSP: '[HEALTHCARE FACILITY]',
  PATORG: '[ORGANIZATION]', STREET: '[ADDRESS]', CITY: '[CITY]', ZIP: '[ZIP CODE]', PHONE: '[PHONE]', EMAIL: '[EMAIL]', ID: '[ID NUMBER]',
};

export function nerEnabled() {
  return !!config.deid.nerUrl;
}

/**
 * @param {string} text  output of the deterministic pass (already contains [PLACEHOLDERS])
 * @param {{ keep?: (s: string, type: string) => boolean }} opts
 * @returns {Promise<{ text: string, count: number, kinds: Record<string, number> }>}
 */
export async function applyNer(text, opts = {}) {
  if (!nerEnabled() || !text) return { text, count: 0, kinds: {} };
  let results;
  try {
    const res = await fetch(`${config.deid.nerUrl.replace(/\/$/, '')}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, language: 'en', score_threshold: config.deid.nerScoreThreshold }),
      signal: AbortSignal.timeout(config.deid.nerTimeoutMs),
    });
    if (!res.ok) throw new Error(`NER service returned ${res.status}`);
    results = await res.json();
    if (!Array.isArray(results)) throw new Error('Unexpected NER response');
  } catch (e) {
    throw new DeidUnavailableError(String(e.message || e).slice(0, 200));
  }

  const kinds = {};
  const spans = results
    .filter((r) => ENTITY_MAP[r.entity_type] && Number.isInteger(r.start) && Number.isInteger(r.end) && r.end > r.start)
    .filter((r) => {
      const s = text.slice(r.start, r.end);
      if (/[[\]]/.test(s)) return false; // overlaps an existing placeholder
      if (text[r.start - 1] === '[' || text[r.end] === ']') return false;
      if (opts.keep && opts.keep(s, r.entity_type)) return false;
      return true;
    })
    .sort((a, b) => b.start - a.start);
  let out = text;
  let lastStart = Infinity;
  for (const r of spans) {
    if (r.end > lastStart) continue; // overlapping span already replaced
    out = out.slice(0, r.start) + ENTITY_MAP[r.entity_type] + out.slice(r.end);
    lastStart = r.start;
    kinds[`ner_${r.entity_type.toLowerCase()}`] = (kinds[`ner_${r.entity_type.toLowerCase()}`] || 0) + 1;
  }
  return { text: out, count: Object.values(kinds).reduce((a, b) => a + b, 0), kinds };
}

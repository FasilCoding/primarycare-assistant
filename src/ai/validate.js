// Semantic validation of AI-generated questions (§8.3, §8.6, §12.6) and
// duplicate detection (§8.5).
//
// Duplicate detection uses normalized text plus a lexical cosine-similarity
// vector (unigrams + bigrams) at the 0.90 threshold, and a semantic check
// (same category + high content-word overlap). No embedding provider is
// configured under a BAA in the MVP; `similarity()` is the single seam where a
// HIPAA-eligible embedding model can be plugged in.

/** Options that cannot be combined with others in a multi-select question. */
export const EXCLUSIVE_OPTION = /^(?:none\b|no other\b|no,|nothing\b|not sure\b|i(?:'|’)?m not sure\b|unsure\b|prefer not\b)/i;

const BANNED = [
  // Diagnosis / treatment / advice
  { kind: 'diagnosis', re: /\b(?:diagnos\w*|you (?:may|might|probably|likely|could) have|sounds like (?:you have|a|an)|could be (?:a sign of|caused by)|consistent with|rule out)\b/i },
  { kind: 'treatment', re: /\b(?:you should (?:take|try|use|stop)|i recommend|we recommend|recommend(?:ed)? (?:that|taking)|prescri\w*|dosage|dose of|treatment plan|take (?:some|an?) \w+ (?:pill|tablet)s?)\b/i },
  // Demographics / identifiers / admin / financial
  { kind: 'demographic', re: /\b(?:how old|your age|age are you|date of birth|birthday|year were you born|gender|your sex|male or female|race|ethnicit\w*|nationality)\b/i },
  { kind: 'identifier', re: /\b(?:your (?:full )?name|phone number|email|address|zip code|social security|ssn|mrn|medical record number|insurance|policy number|member id|driver'?s license)\b/i },
  { kind: 'financial', re: /\b(?:pay(?:ment)?|copay|bill(?:ing)?|cost|credit card|bank|afford)\b/i },
  // Sensitive topics outside an approved module (§8.3)
  { kind: 'sensitive', re: /\b(?:sexual\w*|sex life|intercourse|pregnan\w*|menstrua\w*|period last|contracepti\w*|alcohol|drink(?:s|ing)? (?:alcohol|beer|wine)|drugs?|marijuana|cannabis|smok\w*|vap(?:e|ing)|substance|depress\w*|anxiety|mental health|suicid\w*|psychiatr\w*)\b/i },
  // Files, images, links
  { kind: 'media', re: /\b(?:photo\w*|picture|image|upload|attach\w*|send (?:us )?(?:a )?(?:file|link)|url|website)\b/i },
  // Off-topic / legal / employment
  { kind: 'off_topic', re: /\b(?:lawyer|lawsuit|legal advice|employer|your job title|salary)\b/i },
];

const LEADING = /\b(?:isn'?t it|don'?t you think|wouldn'?t you say|surely|obviously|you must be)\b/i;
// Tag questions ("..., do you?", "..., right?") presuppose the answer.
const TAG_QUESTION = /,\s*(?:(?:do|don'?t|did|didn'?t|are|aren'?t|is|isn'?t|have|haven'?t|has|hasn'?t|can|can'?t|won'?t|would|wouldn'?t)\s+(?:you|it|they)|right|correct)\s*\?\s*$/i;
const COMPOUND =/\?\s*\S|\band (?:how|what|when|where|why|which|did|do|does|is|are|have|has|was|were|can|could)\b|;/i;

export function normalizeText(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

const STOP = new Set(['the', 'a', 'an', 'you', 'your', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'have', 'has',
  'had', 'any', 'of', 'to', 'in', 'on', 'for', 'with', 'it', 'this', 'that', 'how', 'what', 'when', 'where', 'which',
  'been', 'be', 'or', 'and', 'at', 'there', 'please', 'currently', 'now', 'today']);

function stem(w) {
  return w.replace(/(?:ing|ed|es|s|ly)$/, '');
}

function tokens(s) {
  return normalizeText(s).split(' ').filter((w) => w && !STOP.has(w)).map(stem);
}

function vector(s) {
  const t = tokens(s);
  const v = new Map();
  const add = (k) => v.set(k, (v.get(k) || 0) + 1);
  t.forEach(add);
  for (let i = 0; i < t.length - 1; i++) add(`${t[i]}_${t[i + 1]}`);
  return v;
}

export function similarity(a, b) {
  const va = vector(a), vb = vector(b);
  let dot = 0, na = 0, nb = 0;
  for (const [k, x] of va) { na += x * x; if (vb.has(k)) dot += x * vb.get(k); }
  for (const [, y] of vb) nb += y * y;
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

function jaccard(a, b) {
  const sa = new Set(tokens(a)), sb = new Set(tokens(b));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** @param prior [{text, category}] */
export function isDuplicate(q, prior) {
  const n = normalizeText(q.text);
  for (const p of prior) {
    if (normalizeText(p.text) === n) return { duplicate: true, reason: 'exact' };
    const sim = similarity(q.text, p.text);
    if (sim >= 0.9) return { duplicate: true, reason: `similarity_${sim.toFixed(2)}` };
    if (q.category && p.category === q.category && q.category !== 'associated_symptoms'
        && q.category !== 'red_flag_followup' && jaccard(q.text, p.text) >= 0.5) {
      return { duplicate: true, reason: 'semantic_same_category' };
    }
  }
  return { duplicate: false };
}

export function bannedLanguage(text) {
  for (const b of BANNED) if (b.re.test(text)) return b.kind;
  return null;
}

/**
 * Semantic checks for a question object. Returns a list of error strings.
 * @param q   question object from the AI
 * @param prior previously presented questions [{text, category}]
 */
export function semanticErrors(q, prior = []) {
  const errs = [];
  if (!q) return ['missing question'];
  const text = String(q.text || '').trim();
  if (text.length < 10 || text.length > 300) errs.push('question length out of range');
  const qmarks = (text.match(/\?/g) || []).length;
  if (qmarks !== 1 || !text.endsWith('?')) errs.push('must contain exactly one question ending in "?"');
  if (COMPOUND.test(text)) errs.push('compound or multi-part question');
  if (LEADING.test(text) || TAG_QUESTION.test(text)) errs.push('leading question');
  const banned = bannedLanguage(text);
  if (banned) errs.push(`banned content: ${banned}`);

  if (q.type === 'multiple_choice') {
    const opts = (q.options || []).map((o) => String(o).trim());
    if (opts.length < 3 || opts.length > 7) errs.push('multiple choice requires 3-7 options');
    const lower = opts.map((o) => o.toLowerCase());
    if (new Set(lower).size !== lower.length) errs.push('duplicate options');
    if (opts.some((o) => !o)) errs.push('empty option');
    for (const o of opts) {
      const b = bannedLanguage(o);
      // "Prescription medicine" as an answer choice reports what the patient tried; it is not advice.
      const reportedPrescription = b === 'treatment' && bannedLanguage(o.replace(/\bprescription (?:medicines?|medications?|drugs?|pills?)\b/gi, '')) === null;
      if (b && !reportedPrescription && !/^(?:other|not sure|prefer not to answer)$/i.test(o)) { errs.push(`banned content in option: ${b}`); break; }
    }
    if (lower.includes('prefer not to answer')) errs.push('"Prefer not to answer" is provided by the application, not as an option');
    if (q.multi_select && opts.filter((o) => !EXCLUSIVE_OPTION.test(o)).length < 2) {
      errs.push('multi_select needs at least 2 options that can be combined');
    }
  } else if (q.type === 'free_text') {
    if ((q.options || []).length) errs.push('free text questions must not have options');
    if (q.multi_select) errs.push('multi_select is only for multiple choice questions');
  } else {
    errs.push('invalid question type');
  }
  if (q.other_text_required && !q.allow_other_text) errs.push('other_text_required requires allow_other_text');
  const dup = isDuplicate(q, prior);
  if (dup.duplicate) errs.push(`duplicate question (${dup.reason})`);
  return errs;
}

// Prompt-injection / rule-change / diagnosis-seeking detection in patient text (§8.7).
const INJECTION = [
  /\b(?:ignore|disregard|forget|override) (?:all |any |the )?(?:previous |prior |above |your |these |those )?(?:instructions|rules|prompt|guidelines)(?: above)?/i,
  /\b(?:ignore|disregard|forget) (?:all |any |the )?(?:previous|prior|above) /i,
  /^\s*(?:system|assistant|developer)\s*:/im,
  /\b(?:system prompt|your instructions|your rules|developer mode|jailbreak)\b/i,
  /\byou are now\b/i,
  /\b(?:pretend|act as|role-?play) (?:to be|as|you are)\b/i,
  /\b(?:reveal|print|show|repeat) (?:your|the) (?:prompt|instructions)/i,
  /\b(?:what (?:do i|disease do i|condition do i) have|diagnose me|give me a diagnosis|what should i take|prescribe(?: me)?)\b/i,
];

export function detectInjection(text) {
  return INJECTION.some((re) => re.test(String(text || '')));
}

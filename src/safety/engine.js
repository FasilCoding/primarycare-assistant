// Deterministic red-flag rule engine (§8.8, §10). Authoritative: the LLM may
// flag a concern but can never clear or override a rule.
import { RULES, INSTRUCTIONS, NEGATORS, SAFETY_RULE_VERSION } from './rules.js';

const compiled = RULES.map((r) => ({
  ...r,
  anyRe: r.any.map((s) => new RegExp(s, 'gi')),
  withRe: r.with ? r.with.map((s) => new RegExp(s, 'gi')) : null,
}));

const AFFIRMATIVE = /^\s*(?:yes|yeah|yep|y|true|i do|i have|currently|right now|constantly)\b/i;

function isNegated(text, index) {
  // Look back within the same clause (up to ~40 chars).
  const start = Math.max(0, index - 40);
  let before = text.slice(start, index);
  const clauseBreak = Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf('!'),
    before.lastIndexOf('?'), before.toLowerCase().lastIndexOf(' but '));
  if (clauseBreak >= 0) before = before.slice(clauseBreak + 1);
  return NEGATORS.test(before);
}

function findPositive(res, text) {
  for (const re of res) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!isNegated(text, m.index)) return true;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return false;
}

/**
 * Build the patient-reported text for one response. For multiple-choice answers
 * that affirm a yes/no question, the question text carries the meaning.
 */
export function responseText({ questionText, questionType, value, additionalText, declined }) {
  if (declined) return additionalText || '';
  const parts = [];
  if (questionType === 'multiple_choice' && AFFIRMATIVE.test(value || '') && questionText) {
    parts.push(questionText.replace(/^(?:are|do|did|have|has|is|does)\s+you\s+/i, 'I ').replace(/\?$/, ''));
  }
  if (value) parts.push(value);
  if (additionalText) parts.push(additionalText);
  return parts.join('. ');
}

/**
 * Evaluate the current (latest-revision) responses of a session.
 * @param items [{ responseId, text }]
 * @returns null or { ruleId, category, code, severity, responseId, ruleVersion }
 */
export function evaluate(items) {
  const all = items.map((i) => i.text || '').join(' \n ');
  let urgent = null;
  for (const rule of compiled) {
    const hitItem = items.find((i) => findPositive(rule.anyRe, i.text || ''));
    if (!hitItem) continue;
    if (rule.withRe && !findPositive(rule.withRe, all)) continue;
    const instr = INSTRUCTIONS[rule.code];
    const result = { ruleId: rule.id, category: rule.category, code: rule.code, severity: instr.severity,
      responseId: hitItem.responseId, ruleVersion: SAFETY_RULE_VERSION };
    if (instr.severity === 'life_threatening') return result;
    if (!urgent) urgent = result;
  }
  return urgent;
}

/** Every rule that matches (one per rule), life-threatening first. */
export function evaluateAll(items) {
  const all = items.map((i) => i.text || '').join(' \n ');
  const hits = [];
  for (const rule of compiled) {
    const hitItem = items.find((i) => findPositive(rule.anyRe, i.text || ''));
    if (!hitItem) continue;
    if (rule.withRe && !findPositive(rule.withRe, all)) continue;
    hits.push({ ruleId: rule.id, category: rule.category, code: rule.code, severity: INSTRUCTIONS[rule.code].severity,
      responseId: hitItem.responseId, ruleVersion: SAFETY_RULE_VERSION });
  }
  return hits.sort((a, b) => (a.severity === 'life_threatening' ? 0 : 1) - (b.severity === 'life_threatening' ? 0 : 1));
}

// Safeguarding disclosures always end the questionnaire so staff can speak with the patient privately.
const ALWAYS_STOP = new Set(['self_harm', 'abuse', 'danger_others']);

/**
 * Life-threatening signs and safeguarding disclosures stop the intake. Other urgent medical signs
 * (for example chest pain without associated symptoms) alert staff and show a warning, and the intake continues.
 */
export function stopsIntake(hit) {
  return hit.severity === 'life_threatening' || ALWAYS_STOP.has(hit.category);
}

export function instructionFor(code) {
  return INSTRUCTIONS[code] || INSTRUCTIONS.IMMEDIATE_DANGER_911;
}

export function alertTypeFor(category) {
  if (category === 'self_harm') return 'self_harm';
  if (category === 'abuse') return 'abuse_disclosure';
  if (category === 'danger_others') return 'threat';
  return 'medical_red_flag';
}

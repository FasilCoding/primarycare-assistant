// Direct-identifier detection and redaction before AI processing (§14.2).
// Clinically relevant ages and dates are intentionally NOT redacted.

const PATTERNS = [
  { kind: 'email', re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { kind: 'url', re: /\b(?:https?:\/\/|www\.)\S+/gi },
  { kind: 'ssn', re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { kind: 'mrn', re: /\b(?:MRN|medical record(?: number)?|chart (?:number|no\.?))\s*[:#]?\s*[A-Z0-9-]{4,}\b/gi },
  { kind: 'phone', re: /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g },
  { kind: 'address', re: /\b\d{1,6}\s+(?:[A-Z][a-z]+\s){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Circle|Highway|Hwy)\b\.?/g },
  { kind: 'name', re: /\b(?:my name is|this is|i am called|name's)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g, group: 1 },
];

const PLACEHOLDER = (kind) => `[${kind.toUpperCase()} REMOVED]`;

/**
 * @param {string} text
 * @param {{knownNames?: string[]}} opts  known patient name parts (application layer only; never stored with clinical data)
 * @returns {{text: string, count: number, kinds: Record<string, number>}}
 */
export function redact(text, opts = {}) {
  if (!text) return { text: text || '', count: 0, kinds: {} };
  let out = String(text);
  const kinds = {};
  const bump = (k) => { kinds[k] = (kinds[k] || 0) + 1; };

  for (const p of PATTERNS) {
    out = out.replace(p.re, (match, g1) => {
      bump(p.kind);
      if (p.group && g1) return match.replace(g1, PLACEHOLDER(p.kind));
      return PLACEHOLDER(p.kind);
    });
  }

  for (const raw of opts.knownNames || []) {
    const part = String(raw || '').trim();
    if (part.length < 3) continue; // avoid over-redacting initials / short words
    // Case-sensitive, capitalized match only: avoids redacting words such as "may" or "bill".
    const cap = part[0].toUpperCase() + part.slice(1).toLowerCase();
    const re = new RegExp(`\\b${cap.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    out = out.replace(re, () => { bump('name'); return PLACEHOLDER('name'); });
  }

  const count = Object.values(kinds).reduce((a, b) => a + b, 0);
  return { text: out, count, kinds };
}

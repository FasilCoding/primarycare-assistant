// Compatibility wrapper: identifier removal now lives in deid.js (rules) and ner.js (optional model).
import { deidentify } from './deid.js';

/** @deprecated use deidentify() / deidentifyForAi() from ./deid.js */
export function redact(text, opts = {}) {
  return deidentify(text, opts);
}

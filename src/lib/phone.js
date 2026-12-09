// US phone number normalization to E.164 (§5.1). US-only MVP.

/** Returns '+1XXXXXXXXXX' or null when the number is not a valid US number. */
export function normalizeUsPhone(input) {
  if (typeof input !== 'string') return null;
  let digits = input.replace(/[^\d]/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  // NANP: area code and exchange cannot start with 0 or 1.
  if (/^[01]/.test(digits) || /^[01]/.test(digits.slice(3))) return null;
  // Reject N11 service codes as area codes and the 555-01XX fictional range.
  if (/^\d11/.test(digits)) return null;
  if (digits.slice(3, 6) === '555' && digits.slice(6, 8) === '01') return null;
  return `+1${digits}`;
}

export function maskPhone(e164OrLast4) {
  const last4 = String(e164OrLast4).slice(-4);
  return `(***) ***-${last4}`;
}

export function last4(e164) {
  return e164.slice(-4);
}

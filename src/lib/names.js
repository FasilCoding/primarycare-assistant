// Patient full-name rule, shared in spirit with UI.patientNameProblem in public/assets/ui.js (keep them in step).
// First and last name are required; middle names and initials are allowed.

const ALLOWED = /^[\p{L}\p{M}' ’.-]+$/u;
const letters = (part) => (part.match(/\p{L}/gu) || []).length;

/** Collapse spaces and trim. */
export function cleanName(input) {
  return String(input ?? '').trim().replace(/\s+/g, ' ');
}

/** Returns a message for the front desk when the name is not a full name, else null. */
export function patientNameProblem(input) {
  const name = cleanName(input);
  if (!name) return "Enter the patient's full name.";
  if (name.length > 100) return 'The name must be 100 characters or fewer.';
  if (!ALLOWED.test(name)) return 'Names can contain only letters, spaces, hyphens, apostrophes and periods.';
  const parts = name.split(' ').filter((p) => letters(p) > 0);
  if (parts.length < 2) return "Enter the patient's first and last name.";
  if (letters(parts[0]) < 2 || letters(parts[parts.length - 1]) < 2) return 'Enter the full first and last name, not initials.';
  return null;
}

// De-identification of patient free text before any AI call (§14.2).
//
// Goal: remove the HIPAA Safe Harbor identifiers (45 CFR 164.514(b)(2)) that can
// appear in intake answers while keeping the clinical meaning:
//   - dates become time relative to the visit ("March 3rd" -> "[6 days before the visit]")
//   - ages over 89 become "90 or older"
//   - names become role placeholders ("my husband Dave" -> "my husband [NAME]")
//   - places smaller than a state, employers, schools and facilities become typed
//     placeholders ([CITY], [WORKPLACE], [SCHOOL], [HEALTHCARE FACILITY])
//   - contact details, record/account/licence numbers, URLs, IPs are removed
// States, countries and years are kept (Safe Harbor allows them); clinically useful
// relative times ("3 days ago", "since last week") are kept unchanged.
//
// This deterministic pass runs on this server. An optional self-hosted NER model
// (src/lib/ner.js, e.g. Microsoft Presidio) can run after it to catch names and
// places these rules miss. No automated method is perfect on free text: treat the
// output as strongly reduced risk, not a legal guarantee of de-identification.

import { applyNer, nerEnabled, DeidUnavailableError } from './ner.js';
import { config } from '../config.js';

const DAY = 86_400_000;

// ── Reference vocabularies ──
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const US_STATES = new Set(['alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'florida', 'georgia',
  'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico', 'new york',
  'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming', 'puerto rico',
  'district of columbia']);
// Countries/regions are kept: travel history is clinically relevant and larger than a state.
const KEEP_PLACES = new Set(['united states', 'usa', 'america', 'canada', 'mexico', 'guatemala', 'honduras', 'el salvador', 'cuba',
  'dominican republic', 'haiti', 'jamaica', 'brazil', 'colombia', 'peru', 'venezuela', 'argentina', 'chile', 'ecuador', 'bolivia',
  'england', 'uk', 'united kingdom', 'ireland', 'scotland', 'france', 'germany', 'spain', 'portugal', 'italy', 'greece', 'poland', 'ukraine',
  'russia', 'turkey', 'israel', 'egypt', 'morocco', 'nigeria', 'ghana', 'kenya', 'ethiopia', 'south africa', 'somalia', 'congo', 'india',
  'pakistan', 'bangladesh', 'nepal', 'china', 'japan', 'korea', 'south korea', 'vietnam', 'thailand', 'philippines', 'indonesia',
  'malaysia', 'cambodia', 'laos', 'afghanistan', 'iran', 'iraq', 'syria', 'lebanon', 'jordan', 'saudi arabia', 'australia', 'new zealand',
  'africa', 'asia', 'europe', 'south america', 'central america', 'caribbean', 'middle east', 'latin america']);
// Capitalized words that follow "in/from/to" but are not places.
const NOT_PLACES = new Set(['english', 'spanish', 'the', 'my', 'a', 'an', 'er', 'icu', 'pain', 'bed', 'general', 'march', 'may', 'june',
  'april', 'august', 'the morning', 'the evening', 'urgent care', 'the er', 'person', 'school', 'work', 'church', 'it', 'there', 'here',
  ...WEEKDAYS, ...MONTHS]);

// Common US given names that are not also everyday words (avoids May, Will, Bill, Grace, Hope, Mark, Pat...).
const FIRST_NAMES = new Set(('james john robert michael david william richard joseph thomas charles christopher daniel matthew anthony donald ' +
  'steven paul andrew joshua kenneth kevin brian george timothy ronald edward jason jeffrey ryan jacob gary nicholas eric jonathan ' +
  'stephen larry justin scott brandon benjamin samuel gregory alexander patrick jack dennis jerry tyler aaron jose adam nathan henry ' +
  'zachary douglas peter kyle noah ethan jeremy walter christian keith roger terry austin sean gerald carl harold dylan arthur ' +
  'lawrence jordan jesse bryan billy bruce gabriel joe logan alan juan albert willie elijah wayne randy vincent liam mason ' +
  'mary patricia jennifer linda elizabeth barbara susan jessica sarah karen lisa nancy betty sandra margaret ashley kimberly emily ' +
  'donna michelle carol amanda melissa deborah stephanie dorothy rebecca sharon laura cynthia amy kathleen angela shirley brenda ' +
  'emma anna pamela nicole samantha katherine christine helen debra rachel carolyn janet maria catherine heather diane olivia julie ' +
  'victoria lauren kelly christina joan evelyn judith andrea hannah megan cheryl jacqueline martha madison teresa gloria sara janice ' +
  'ann kathryn abigail sophia frances jean alice judy isabella julia denise amber marilyn danielle beverly theresa diana natalie ' +
  'brittany charlotte marie kayla alexis lori ava mia harper luis carlos jorge miguel ana sofia lucia camila valentina mohammed ' +
  'muhammad ahmed ali fatima aisha omar yusuf priya raj wei li mei chen').split(/\s+/));

const RELATIONS = 'husband|wife|partner|spouse|boyfriend|girlfriend|fianc[eé]e?|son|daughter|child|kid|baby|mother|mom|mum|father|dad|' +
  'brother|sister|grandmother|grandma|granny|grandfather|grandpa|grandson|granddaughter|aunt|uncle|cousin|nephew|niece|friend|' +
  'neighbou?r|roommate|boss|manager|coworker|co-worker|colleague|teacher|coach|caregiver|nanny|pastor|landlord|stepson|stepdaughter|' +
  'stepmother|stepfather|stepmom|stepdad|in-law|mother-in-law|father-in-law|sister-in-law|brother-in-law';

const STATE_ABBR = 'AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC|PR';
const CAP_NAME = "[A-Z][a-z'’-]+(?:\\s+[A-Z][a-z'’-]+){0,2}";

// ── Helpers ──
function ymd(date, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).reduce((a, p) => ({ ...a, [p.type]: p.value }), {});
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
}
const utcDay = (y, m, d) => Date.UTC(y, m - 1, d);

function relativePhrase(days) {
  if (days === 0) return '[the day of the visit]';
  const after = days < 0;
  const n = Math.abs(days);
  const side = after ? 'after' : 'before';
  if (n === 1) return `[1 day ${side} the visit]`;
  if (n < 60) return `[${n} days ${side} the visit]`;
  if (n < 730) return `[about ${Math.round(n / 30.44)} months ${side} the visit]`;
  return `[about ${Math.round(n / 365.25)} years ${side} the visit]`;
}

function monthIndex(word) {
  const w = word.toLowerCase().slice(0, 3);
  return MONTHS.findIndex((m) => m.startsWith(w));
}

function thanksgiving(y) {
  const first = new Date(Date.UTC(y, 10, 1)).getUTCDay();
  return 1 + ((4 - first + 7) % 7) + 21;
}

/** Places Safe Harbor allows (states, countries, regions): the NER pass keeps them too. */
export function isAllowedPlace(s) {
  const p = String(s || '').trim().toLowerCase();
  return US_STATES.has(p) || KEEP_PLACES.has(p);
}

/**
 * Full pipeline used before every AI call: deterministic rules, then the optional
 * self-hosted NER pass. Throws DeidUnavailableError when NER is configured as
 * required but unavailable (callers then skip the AI call).
 */
export async function deidentifyForAi(text, ctx = {}) {
  const first = deidentify(text, ctx);
  if (!nerEnabled()) return first;
  try {
    const second = await applyNer(first.text, { keep: (s, type) => /LOC|GPE|CITY/.test(type) && isAllowedPlace(s) });
    const kinds = { ...first.kinds };
    for (const [k, v] of Object.entries(second.kinds)) kinds[k] = (kinds[k] || 0) + v;
    return { text: second.text, count: first.count + second.count, kinds };
  } catch (e) {
    if (config.deid.nerRequired) throw e;
    return first;
  }
}

export { DeidUnavailableError };

// ── Main entry point ──
/**
 * @param {string} text
 * @param {object} ctx
 * @param {Date}   [ctx.referenceDate]  the visit (intake) date; defaults to now
 * @param {string} [ctx.timezone]       practice timezone for calendar maths
 * @param {string[]} [ctx.knownNames]   patient's own name parts (replaced with [PATIENT])
 * @returns {{ text: string, count: number, kinds: Record<string, number> }}
 */
export function deidentify(text, ctx = {}) {
  if (!text) return { text: text || '', count: 0, kinds: {} };
  let out = String(text);
  const kinds = {};
  const bump = (k) => { kinds[k] = (kinds[k] || 0) + 1; };
  const ref = ymd(ctx.referenceDate ? new Date(ctx.referenceDate) : new Date(), ctx.timezone);
  const refDay = utcDay(ref.y, ref.m, ref.d);
  const sub = (re, kind, fn) => {
    out = out.replace(re, (...args) => {
      const r = fn ? fn(...args) : `[${kind.toUpperCase()}]`;
      if (r !== args[0]) bump(kind);
      return r;
    });
  };
  // Days between the visit and a calendar date; year inferred (most recent, allowing ~1 month ahead) when absent.
  const daysTo = (m, d, y) => {
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    let year = y;
    if (year == null) {
      year = ref.y;
      if (utcDay(year, m, d) - refDay > 31 * DAY) year -= 1;
    } else if (year < 100) year += year > (ref.y % 100) + 1 ? 1900 : 2000;
    return Math.round((refDay - utcDay(year, m, d)) / DAY);
  };

  // 1) Contact details, identifiers and numbers (before dates so they are not misread).
  sub(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, 'email');
  sub(/\b(?:https?:\/\/|www\.)\S+/gi, 'url');
  sub(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, 'ip address');
  sub(/(^|[^\w@])@[A-Za-z0-9_]{3,30}\b/g, 'social handle', (m, pre) => `${pre}[SOCIAL HANDLE]`);
  sub(/\b\d{3}-\d{2}-\d{4}\b/g, 'ssn');
  sub(/\b(?:MRN|medical record(?: number| no\.?)?|chart (?:number|no\.?)|account(?: number| no\.?| #)?|acct\.?|member id|member number|policy(?: number| no\.?)?|insurance id|group number|claim number|patient id|license(?: number| no\.?)?|licence(?: number)?|passport(?: number)?|plate(?: number)?|vin)\s*[:#]?\s*[A-Z0-9][A-Z0-9-]{3,}\b/gi,
    'record number', () => '[ID NUMBER]');
  sub(/\b(?:\d[ -]?){13,19}\b/g, 'card number', () => '[NUMBER]');
  sub(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, 'phone');
  sub(/\b(?:P\.?\s?O\.?\s?Box|post office box)\s*\d+\b/gi, 'address');
  sub(/\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?:[A-Z0-9][a-z0-9]*\s){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Ter|Circle|Cir|Highway|Hwy|Parkway|Pkwy|Trail|Trl|Square|Sq)\b\.?(?:\s*(?:Apt|Apartment|Unit|Suite|Ste|#)\.?\s*[A-Z0-9-]+)?/g, 'address');
  sub(/\b(?:apt|apartment|unit|suite)\.?\s*#?\s*\d+[A-Z]?\b/gi, 'address');
  sub(/\b(?:zip(?: code)?\s*[:#]?\s*)?\d{5}(?:-\d{4})\b|\bzip(?: code)?\s*[:#]?\s*\d{5}\b/gi, 'zip code');
  sub(new RegExp(`\\b(${STATE_ABBR}|${[...US_STATES].map((x) => x.replace(/\b\w/g, (c) => c.toUpperCase())).join('|')})\\s+\\d{5}\\b`, 'g'), 'zip code',
    (m, st) => `${st} [ZIP CODE]`);
  sub(new RegExp(`\\b([A-Z][a-z]+(?:\\s[A-Z][a-z]+){0,2}),\\s*(${STATE_ABBR})\\b`, 'g'), 'location', (m, city, st) =>
    (KEEP_PLACES.has(city.toLowerCase()) || US_STATES.has(city.toLowerCase()) ? m : `[CITY], ${st}`));

  // 2) Ages over 89 and birth years implying them.
  const age90 = (n) => Number(n) >= 90 && Number(n) <= 125;
  sub(/\b(\d{2,3})(\s*|-)(years?|yrs?|y\/?o)(-|\s+)old\b/gi, 'age over 89', (m, n) => (age90(n) ? '90 or more years old' : m));
  sub(/\b(\d{2,3})\s*(?:y\/o|yo|yrs?(?= old)?)\b/gi, 'age over 89', (m, n) => (age90(n) ? '90 or older' : m));
  sub(/\b(age[ds]?|aged|i am|i'm|im|turning|turned)\s+(\d{2,3})\b(?!\s*(?:%|percent|degrees|°|lbs?|pounds|kg|mg|minutes|hours|days|times|or older|or more|years?|yrs?|y\/?o|-year))/gi,
    'age over 89', (m, w, n) => (age90(n) ? `${w} 90 or older` : m));
  sub(new RegExp(`\\b((?:he|she|they|i|${RELATIONS})(?:'s)?\\s+(?:is|was|just turned|turned|turns|will be))\\s+(\\d{2,3})\\b(?!\\s*(?:%|degrees|°|lbs?|pounds|kg|mg|minutes|hours|days|times))`, 'gi'),
    'age over 89', (m, lead, n) => (age90(n) ? `${lead} 90 or older` : m));
  sub(new RegExp(`\\b((?:${RELATIONS})(?:\\s+\\[NAME\\])?),\\s*(\\d{2,3}),`, 'gi'), 'age over 89', (m, who, n) => (age90(n) ? `${who}, 90 or older,` : m));
  sub(/\bborn\s+(?:in\s+)?((?:19|20)\d{2})\b/gi, 'age over 89', (m, y) => (ref.y - Number(y) >= 90 ? 'born [90 or more years before the visit]' : m));

  // 3) Dates -> time relative to the visit.
  const ORD = '(?:st|nd|rd|th)?';
  // "March 3rd, 2026" / "Mar 3" / "March the 3rd"
  sub(new RegExp(`\\b(${MONTH_RE})\\.?\\s+(?:the\\s+)?(\\d{1,2})${ORD}\\b(?:,?\\s+((?:19|20)\\d{2}))?`, 'gi'), 'date', (m, mo, d, y) => {
    const days = daysTo(monthIndex(mo) + 1, Number(d), y ? Number(y) : null);
    return days == null ? m : relativePhrase(days);
  });
  // "3rd of March 2026" / "3 March"
  sub(new RegExp(`\\b(\\d{1,2})${ORD}\\s+(?:of\\s+)?(${MONTH_RE})\\b\\.?(?:,?\\s+((?:19|20)\\d{2}))?`, 'gi'), 'date', (m, d, mo, y) => {
    const days = daysTo(monthIndex(mo) + 1, Number(d), y ? Number(y) : null);
    return days == null ? m : relativePhrase(days);
  });
  // ISO 2026-03-03
  sub(/\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/g, 'date', (m, y, mo, d) => {
    const days = daysTo(Number(mo), Number(d), Number(y));
    return days == null ? m : relativePhrase(days);
  });
  // 3/3/2026, 3-3-26 (with a year: always a date)
  sub(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b/g, 'date', (m, mo, d, y) => {
    const days = daysTo(Number(mo), Number(d), Number(y));
    return days == null ? m : relativePhrase(days);
  });
  // 3/3 without a year only after a date word (so "pain 8/10" and "1/2 tablet" stay)
  sub(/\b(on|since|from|until|till|starting|started|began|beginning|after|before|around)\s+(\d{1,2})\/(\d{1,2})\b(?!\s*(?:pain|tablets?|pills?))/gi, 'date', (m, w, mo, d) => {
    const days = daysTo(Number(mo), Number(d), null);
    return days == null ? m : `${w} ${relativePhrase(days)}`;
  });
  // "March 2025" -> months before the visit
  sub(new RegExp(`\\b(${MONTH_RE})\\.?,?\\s+((?:19|20)\\d{2})\\b`, 'gi'), 'date', (m, mo, y) => {
    const months = (ref.y - Number(y)) * 12 + (ref.m - (monthIndex(mo) + 1));
    if (months === 0) return '[this month]';
    if (months < 0) return `[about ${-months} month${months === -1 ? '' : 's'} after the visit]`;
    return months < 24 ? `[about ${months} month${months === 1 ? '' : 's'} before the visit]` : `[about ${Math.round(months / 12)} years before the visit]`;
  });
  // Month alone: "since March", "last October", "early June" (capitalized; "May" only after a cue word)
  sub(/\b(in|since|during|until|till|from|last|this past|early|mid|late|of|around|by|before|after)(\s+|-)(January|February|March|April|May|June|July|August|September|October|November|December)\b(?!\s+\d)/g,
    'date', (m, cue, sp, mo) => {
      let months = ref.m - (monthIndex(mo) + 1);
      if (months < 0 || (months === 0 && /last/i.test(cue))) months += 12;
      const phrase = months === 0 ? '[this month]' : `[about ${months} month${months === 1 ? '' : 's'} before the visit]`;
      return /^(last|this past)$/i.test(cue) ? phrase : `${cue}${sp}${phrase}`;
    });
  sub(/(^|[.!?]\s+|\n)(January|February|March|April|June|July|August|September|October|November|December)\b(?!\s+\d)/g, 'date', (m, pre, mo) => {
    let months = ref.m - (monthIndex(mo) + 1);
    if (months < 0) months += 12;
    return `${pre}${months === 0 ? '[This month]' : `[About ${months} month${months === 1 ? '' : 's'} before the visit]`}`;
  });
  // Weekdays: "since Monday", "last Tuesday", "on fri"
  sub(/\b(last|this past|on|since|from|until|till|by|before|after|this)?(\s*)\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thur?s?|fri|sat)\b(?:\s+(morning|afternoon|evening|night))?/gi,
    'date', (m, cue = '', sp, wd, part) => {
      if (!cue && wd.length <= 3 && wd === wd.toLowerCase()) return m; // "sat", "sun" as ordinary words
      const idx = WEEKDAYS.findIndex((w) => w.startsWith(wd.toLowerCase().slice(0, 3)));
      const refDow = new Date(refDay).getUTCDay();
      let days = (refDow - idx + 7) % 7;
      if (days === 0 && /last|past/i.test(cue)) days = 7;
      const phrase = relativePhrase(days).replace(']', part ? `, ${part}]` : ']');
      if (!cue) return `${sp}${phrase}`;
      return /^(last|this past|this)$/i.test(cue) ? phrase : `${cue}${sp}${phrase}`;
    });
  // Holidays (most recent occurrence)
  const holiday = (m, d) => { let days = daysTo(m, d, null); if (days < 0) days = daysTo(m, d, ref.y - 1); return relativePhrase(days); };
  sub(/\b(christmas eve)\b/gi, 'date', () => holiday(12, 24));
  sub(/\b(christmas(?: day)?|xmas)\b/gi, 'date', () => holiday(12, 25));
  sub(/\b(new year'?s eve)\b/gi, 'date', () => holiday(12, 31));
  sub(/\b(new year'?s(?: day)?)\b/gi, 'date', () => holiday(1, 1));
  sub(/\b(valentine'?s(?: day)?)\b/gi, 'date', () => holiday(2, 14));
  sub(/\b(halloween)\b/gi, 'date', () => holiday(10, 31));
  sub(/\b(the\s+)?(4th of july|fourth of july|july 4th|independence day)\b/gi, 'date', () => holiday(7, 4));
  sub(/\b(thanksgiving)\b/gi, 'date', () => {
    let y = ref.y; let days = daysTo(11, thanksgiving(y), y);
    if (days < 0) { y -= 1; days = daysTo(11, thanksgiving(y), y); }
    return relativePhrase(days);
  });

  // 4) Facilities, schools, employers.
  const ORG = "(?:[A-Z][A-Za-z.&'’-]*\\s+){1,4}";
  sub(new RegExp(`\\b${ORG}(?:Hospital|Medical Center|Medical Centre|Health Center|Health System|Clinic|Urgent Care|Emergency Room|ER|Pharmacy|Nursing Home|Rehab(?:ilitation)? Center|Health)\\b`, 'g'),
    'healthcare facility', () => '[HEALTHCARE FACILITY]');
  sub(new RegExp(`\\b${ORG}(?:Elementary|Middle|High|Junior High|Primary|Secondary)?\\s*(?:School|Academy|University|College|Institute|Daycare|Preschool)\\b`, 'g'),
    'school', () => '[SCHOOL]');
  sub(/\b(?:University|College) of (?:[A-Z][a-z]+\s?){1,3}/g, 'school', () => '[SCHOOL]');
  sub(new RegExp(`\\b${ORG}(?:Inc|LLC|Ltd|Corp|Corporation|Company|Co|Group|Industries|Restaurant|Cafe|Diner|Bar|Grill|Hotel|Factory|Plant|Warehouse|Church|Mosque|Temple|Synagogue)\\b\\.?`, 'g'),
    'organization', () => '[ORGANIZATION]');
  sub(/\b(work(?:s|ed|ing)?\s+(?:at|for)|drive(?:s|ing)?\s+for|deliver(?:s|ing)?\s+for|volunteer(?:s|ing)?\s+(?:at|for)|play(?:s|ed|ing)?\s+for|coach(?:es|ing)?\s+(?:at|for)|job\s+at|employed\s+(?:at|by)|employer\s+is|shift\s+at|teach(?:es|ing)?\s+at|go(?:es)?\s+to\s+school\s+at|stud(?:y|ies|ying)\s+at)\s+((?:the\s+)?[A-Z][\w&'’.-]*(?:\s+[A-Z][\w&'’.-]*){0,4})/g,
    'workplace', (m, verb, name) => (/^\[/.test(name) ? m : `${verb} [WORKPLACE]`));

  // 5) Places smaller than a state.
  sub(/\b(?:[A-Z][a-z]+\s){0,2}(?:County|Parish|Township|Borough|Village|Heights|Springs|Beach|City)\b/g, 'location', (m) =>
    (KEEP_PLACES.has(m.toLowerCase()) ? m : '[LOCATION]'));
  sub(/\b(live|lives|living|lived|moved|moving|staying|stay|visiting|visited|vacation(?:ing)?|travel(?:l?ed|l?ing)?|trip|flew|drove|came back|back|went|came|be|was|am|from|near|in|to|at)\s+(in|to|from|near|at)?\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})(?:,\s*([A-Z]{2}|[A-Z][a-z]+(?:\s[A-Z][a-z]+)?))?\b/g,
    'location', (m, verb, prep, place, state) => {
      const p = place.toLowerCase();
      if (US_STATES.has(p) || KEEP_PLACES.has(p) || NOT_PLACES.has(p) || NOT_PLACES.has(p.split(' ')[0])) return m;
      if (FIRST_NAMES.has(p.split(' ')[0]) && !prep && !/^(from|in|near|to|at)$/i.test(verb)) return m; // names handled below
      if (!prep && !/^(from|in|near|to|at)$/i.test(verb)) return m; // need a preposition before a place
      const keepState = state && (US_STATES.has(state.toLowerCase()) || /^[A-Z]{2}$/.test(state)) ? `, ${state}` : '';
      return `${verb} ${prep ? `${prep} ` : ''}[CITY]${keepState}`.replace(/\s+/g, ' ');
    });

  // 6) Names.
  for (const raw of ctx.knownNames || []) {
    const part = String(raw || '').trim();
    if (part.length < 2) continue;
    const esc = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Case-insensitive for distinctive parts; capitalized-only for parts that are also words (e.g. "Will", "May").
    const re = part.length >= 4 && !/^(will|may|june|april|grace|hope|faith|mark|rose|bill|joy|dawn|summer|pat|art|frank|lily|ivy)$/i.test(part)
      ? new RegExp(`\\b${esc}\\b`, 'gi') : new RegExp(`\\b${part[0].toUpperCase()}${esc.slice(1).toLowerCase()}\\b`, 'g');
    sub(re, 'patient name', () => '[PATIENT]');
  }
  sub(new RegExp(`\\b(my name is|my name's|name is|i am called|call me|this is|it's|signed,?)\\s+(${CAP_NAME})`, 'g'), 'name', (m, lead, name) =>
    (/^\[/.test(name) ? m : `${lead} [NAME]`));
  sub(new RegExp(`\\b(Dr|Doctor|Dr\\.|Nurse|NP|PA|Mr|Mrs|Ms|Miss|Mx|Mr\\.|Mrs\\.|Ms\\.)\\.?\\s+(${CAP_NAME})`, 'g'), 'name', (m, title) =>
    `${title.replace(/\.$/, '')}${/^(Dr|Doctor|Nurse|NP|PA)$/i.test(title.replace(/\.$/, '')) ? ' [CLINICIAN NAME]' : ' [NAME]'}`);
  sub(new RegExp(`\\b((?:[Mm]y|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir)\\s+(?:${RELATIONS})(?:'s)?)(,?\\s+)(?:named\\s+|called\\s+)?(${CAP_NAME})`, 'g'), 'name', (m, rel, sep, name) => {
    if (NOT_PLACES.has(name.toLowerCase())) return m;
    return `${rel}${sep}[NAME]`;
  });
  sub(new RegExp(`\\b(named|called)\\s+(${CAP_NAME})`, 'g'), 'name', (m, w) => `${w} [NAME]`);
  // Common given names (optionally followed by a capitalized surname)
  out = out.replace(/\b([A-Z][a-z]+)(?:\s+([A-Z][a-z]+))?('s)?\b/g, (m, first, last, poss) => {
    if (!FIRST_NAMES.has(first.toLowerCase())) return m;
    bump('name');
    const keepNext = last && (US_STATES.has(last.toLowerCase()) || KEEP_PLACES.has(last.toLowerCase())) ? ` ${last}` : '';
    return `[NAME]${keepNext}${poss || ''}`;
  });
  // Initials signed off: "- J.S."
  sub(/(?:^|\s)[-–—]\s*[A-Z]\.\s?[A-Z]\.?\s*$/g, 'name', () => ' [NAME]');

  out = out.replace(/\s{2,}/g, ' ').trim();
  const count = Object.values(kinds).reduce((a, b) => a + b, 0);
  return { text: out, count, kinds };
}

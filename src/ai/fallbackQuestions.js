// Clinician-approved static fallback question bank (§8.6, §23.4).
// STATUS: DRAFT — requires clinical governance sign-off before pilot (§24).
// Used when the AI is unavailable, returns invalid output after two retries,
// or when a prompt-injection attempt is detected.

export const FALLBACK_VERSION = 'fallback-bank-2026-12-11.2-draft';

/**
 * Fixed "details" screen asked right after the reason for visit (clinical complaints only).
 * Three single-choice parts on one screen; counts as one question.
 */
export const DETAILS_QUESTION = {
  category: 'details', type: 'details', text: 'A few quick details about this problem',
  options: [
    { key: 'onset', short: 'Started', label: 'When did it start?',
      options: ['Today', '1-3 days ago', '4-7 days ago', '1-4 weeks ago', 'More than a month ago', 'Not sure'] },
    { key: 'severity', short: 'Severity', label: 'How bad is it right now?',
      options: ['Mild', 'Moderate', 'Severe', 'Not sure'] },
    { key: 'frequency', short: 'How often', label: 'How often do you notice it?',
      options: ['All the time', 'Several times a day', 'Once a day or less', 'It comes and goes', 'Not sure'] },
  ],
  multi_select: false, allow_other_text: false, other_text_required: false,
};

export const FALLBACK_QUESTIONS = [
  { category: 'onset', text: 'When did this problem start?', type: 'multiple_choice',
    options: ['Today', '1-3 days ago', '4-7 days ago', '1-4 weeks ago', 'More than a month ago', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'severity', text: 'How bad is it right now?', type: 'multiple_choice',
    options: ['Mild', 'Moderate', 'Severe', 'It comes and goes', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'progression', text: 'Since it started, is it getting better, worse, or staying the same?', type: 'multiple_choice',
    options: ['Getting better', 'Getting worse', 'Staying the same', 'It comes and goes', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'location', text: 'Where on your body do you notice this problem the most?', type: 'free_text',
    options: [], allow_other_text: false, other_text_required: false },
  { category: 'associated_symptoms', text: 'Which of these other symptoms have you noticed along with this?', type: 'multiple_choice',
    options: ['Fever or chills', 'Nausea or vomiting', 'Tiredness', 'Dizziness', 'No other symptoms', 'Other', 'Not sure'],
    multi_select: true, allow_other_text: true, other_text_required: true },
  { category: 'frequency', text: 'How often does this happen?', type: 'multiple_choice',
    options: ['All the time', 'Several times a day', 'About once a day', 'A few times a week', 'Less often', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'prior_actions', text: 'What have you tried so far to help with this?', type: 'multiple_choice',
    options: ['Nothing yet', 'Over-the-counter medicine', 'Rest', 'Ice or heat', 'Saw another provider', 'Other'],
    multi_select: true, allow_other_text: true, other_text_required: true },
  { category: 'prior_episodes', text: 'Have you had this same problem before?', type: 'multiple_choice',
    options: ['No, this is the first time', 'Yes, once before', 'Yes, many times', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'functional_impact', text: 'How much is this affecting your daily activities?', type: 'multiple_choice',
    options: ['Not at all', 'A little', 'A lot', 'I cannot do my usual activities', 'Not sure'],
    allow_other_text: true, other_text_required: false },
  { category: 'modifying_factors', text: 'What, if anything, makes this problem worse?', type: 'multiple_choice',
    options: ['Moving or being active', 'Eating or drinking', 'Lying down', 'Stress', 'Nothing I have noticed', 'Other', 'Not sure'],
    multi_select: true, allow_other_text: true, other_text_required: true },
];

/**
 * Pick the first fallback question whose category is not yet covered and whose
 * text was not already presented. Returns null when the bank is exhausted.
 */
export function pickFallback(usedCategories = [], usedTexts = [], preferCategories = []) {
  const used = new Set(usedCategories);
  const texts = new Set(usedTexts.map((t) => t.toLowerCase()));
  const pool = FALLBACK_QUESTIONS.filter((q) => !used.has(q.category) && !texts.has(q.text.toLowerCase()));
  const preferred = pool.find((q) => preferCategories.includes(q.category));
  return structuredClone(preferred || pool[0] || null);
}

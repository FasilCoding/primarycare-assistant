// JSON Schemas for AI output (§12). Two flavors:
//  - *_WIRE: sent to the model as a structured-output format (only the subset the
//    API supports: no length or numeric constraints).
//  - strict schemas: enforced locally with Ajv, including lengths and counts.
// The backend — not the model — controls status, numbering, timestamps,
// termination and summary versions (§12.1).
import Ajv from 'ajv';

export const CATEGORIES = ['onset', 'duration', 'severity', 'location', 'frequency', 'progression',
  'associated_symptoms', 'modifying_factors', 'prior_episodes', 'prior_actions', 'functional_impact',
  'red_flag_followup', 'clarification'];

const questionWire = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'type', 'options', 'multi_select', 'allow_other_text', 'other_text_required', 'category'],
  properties: {
    text: { type: 'string' },
    type: { type: 'string', enum: ['multiple_choice', 'free_text'] },
    options: { type: 'array', items: { type: 'string' } },
    multi_select: { type: 'boolean' },
    allow_other_text: { type: 'boolean' },
    other_text_required: { type: 'boolean' },
    category: { type: 'string', enum: CATEGORIES },
  },
};

export const AI_QUESTION_WIRE = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'complaint_type', 'question', 'covered_categories', 'sufficient_information', 'open_questions', 'safety', 'uncertainties'],
  properties: {
    action: { type: 'string', enum: ['ask', 'complete'] },
    complaint_type: { type: 'string', enum: ['clinical', 'administrative'] },
    question: { anyOf: [questionWire, { type: 'null' }] },
    covered_categories: { type: 'array', items: { type: 'string', enum: CATEGORIES } },
    sufficient_information: { type: 'boolean' },
    // Points still unclear that the patient could answer in one simple question.
    open_questions: { type: 'array', items: { type: 'string' } },
    safety: {
      type: 'object', additionalProperties: false, required: ['warning_detected', 'concern'],
      properties: { warning_detected: { type: 'boolean' }, concern: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
    },
    uncertainties: { type: 'array', items: { type: 'string' } },
  },
};

const questionStrict = {
  ...questionWire,
  // Older outputs and providers may omit multi_select; it then defaults to single choice.
  required: questionWire.required.filter((k) => k !== 'multi_select'),
  properties: {
    ...questionWire.properties,
    text: { type: 'string', minLength: 10, maxLength: 300 },
    options: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, maxItems: 7 },
  },
};

export const AI_QUESTION_STRICT = {
  ...AI_QUESTION_WIRE,
  required: AI_QUESTION_WIRE.required.filter((k) => k !== 'open_questions'),
  properties: {
    ...AI_QUESTION_WIRE.properties,
    question: { anyOf: [questionStrict, { type: 'null' }] },
    uncertainties: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 10 },
    open_questions: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 10 },
  },
};

// ── Summary (§11 FINAL SUMMARY, §13.2) ──
const strArr = { type: 'array', items: { type: 'string' } };
const nullableStr = { anyOf: [{ type: 'string' }, { type: 'null' }] };

export const SUMMARY_FIELDS = ['narrative', 'chief_complaint', 'symptom_description', 'onset', 'duration', 'severity', 'location',
  'associated_symptoms', 'modifying_factors', 'positive_findings', 'negative_findings', 'relevant_history', 'prior_actions',
  'functional_impact', 'uncertainties', 'suggested_discussion_points', 'provenance'];

export const AI_SUMMARY_WIRE = {
  type: 'object',
  additionalProperties: false,
  required: SUMMARY_FIELDS,
  properties: {
    narrative: { type: 'string' },
    chief_complaint: nullableStr,
    symptom_description: nullableStr,
    onset: nullableStr,
    duration: nullableStr,
    severity: nullableStr,
    location: nullableStr,
    associated_symptoms: strArr,
    modifying_factors: strArr,
    positive_findings: strArr,
    negative_findings: strArr,
    relevant_history: strArr,
    prior_actions: strArr,
    functional_impact: nullableStr,
    uncertainties: strArr,
    suggested_discussion_points: strArr,
    provenance: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['field', 'answer_ids'],
        properties: { field: { type: 'string' }, answer_ids: strArr },
      },
    },
  },
};

// Stored summary = AI fields + backend-controlled fields.
export const CLINICAL_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [...SUMMARY_FIELDS, 'partial', 'safety_screening'],
  properties: {
    ...AI_SUMMARY_WIRE.properties,
    narrative: { type: 'string', minLength: 1, maxLength: 1200 },
    partial: { type: 'boolean' },
    safety_screening: { type: 'string', minLength: 1 },
  },
};

// ── §12 response envelope (built by the backend, validated before use) ──
export const ENVELOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'questions_answered', 'maximum_questions', 'question_number', 'question', 'safety',
    'completion', 'termination', 'clinical_summary', 'meta'],
  properties: {
    status: { enum: ['in_progress', 'completed', 'stopped_patient_called_in', 'stopped_emergency', 'stopped_by_patient', 'expired', 'cancelled'] },
    questions_answered: { type: 'integer', minimum: 0, maximum: 10 },
    maximum_questions: { const: 10 },
    question_number: { anyOf: [{ type: 'integer', minimum: 1, maximum: 10 }, { type: 'null' }] },
    question: {
      anyOf: [{
        type: 'object', additionalProperties: false,
        required: ['text', 'type', 'options', 'allow_other_text', 'other_text_required'],
        properties: {
          text: { type: 'string', minLength: 10, maxLength: 300 },
          type: { enum: ['free_text', 'multiple_choice'] },
          options: { type: 'array', items: { type: 'string' }, maxItems: 7, uniqueItems: true },
          allow_other_text: { type: 'boolean' },
          other_text_required: { type: 'boolean' },
        },
      }, { type: 'null' }],
    },
    safety: {
      type: 'object', additionalProperties: false, required: ['warning_detected', 'escalation_required', 'instruction_code'],
      properties: {
        warning_detected: { type: 'boolean' },
        escalation_required: { type: 'boolean' },
        instruction_code: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    completion: {
      type: 'object', additionalProperties: false, required: ['sufficient_information', 'reason'],
      properties: {
        sufficient_information: { type: 'boolean' },
        reason: { enum: [null, 'sufficient_information', 'question_limit_reached', 'stopped_by_staff', 'emergency_stop', 'patient_ended', 'expired', 'cancelled'] },
      },
    },
    termination: {
      anyOf: [{
        type: 'object', additionalProperties: false, required: ['reason', 'triggered_by_role', 'timestamp'],
        properties: { reason: { type: 'string' }, triggered_by_role: { type: 'string' }, timestamp: { type: 'string' } },
      }, { type: 'null' }],
    },
    clinical_summary: { anyOf: [CLINICAL_SUMMARY_SCHEMA, { type: 'null' }] },
    meta: {
      type: 'object', additionalProperties: false, required: ['prompt_version', 'model', 'generated_at'],
      properties: { prompt_version: { type: 'string' }, model: { type: 'string' }, generated_at: { type: 'string' } },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: false });
export const validateAiQuestion = ajv.compile(AI_QUESTION_STRICT);
export const validateAiSummary = ajv.compile(AI_SUMMARY_WIRE);
export const validateClinicalSummary = ajv.compile(CLINICAL_SUMMARY_SCHEMA);
export const validateEnvelope = ajv.compile(ENVELOPE_SCHEMA);

export function ajvErrors(fn) {
  return (fn.errors || []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}

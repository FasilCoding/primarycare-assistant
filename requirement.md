Below is the consolidated and updated Software Requirements Specification (SRS), incorporating all decisions made so far. It is structured as a standalone Markdown requirements document that can be given directly to a software developer or used as the foundation for an AI coding assistant.

Writing

# Software Requirements Specification (SRS)

# AI-Assisted Primary Care Patient Intake Application

**Document Version:** 2.0\
**Project Type:** Standalone Responsive Web Application\
**Initial Target Market:** Independent Primary Care Medical Offices\
**Primary Users:** Front Desk Staff, Nurses, Physicians\
**Status:** MVP Requirements

---

# 1\. Project Overview

## 1.1 Purpose

Develop a simple, responsive web application that uses artificial intelligence (AI) to collect structured patient history before a primary care office visit.

The application will allow front desk staff to register a patient using their name and mobile phone number. The system will automatically generate a unique, temporary intake link and send it to the patient through SMS.

The patient opens the link on their smartphone and is presented with a simple interface containing one initial free-text question:

**"What brings you in today?"**

After the patient submits their response, AI analyzes the information and dynamically generates relevant follow-up questions.

Questions should primarily use multiple-choice answers, with an optional free-text response when necessary.

Only one question is displayed at a time.

The AI should collect the minimum amount of relevant information necessary to prepare a useful clinical history for physician review.

The system must never ask more than 10 total questions, including the initial question.

Once sufficient information has been collected, the AI generates a structured clinical summary for the physician to review and discuss with the patient.

The application is an AI-assisted patient history collection tool. It does not independently diagnose patients, prescribe medication, or recommend treatment.

## 1.2 Product Vision

Create an easy-to-use patient intake application that:

- Reduces time spent collecting routine patient history.
- Improves consistency of patient information.
- Uses AI to dynamically select relevant follow-up questions.
- Avoids lengthy and repetitive questionnaires.
- Gives physicians a concise clinical summary before seeing the patient.
- Requires no patient account or application installation.
- Can operate independently of existing EHR systems.
- Protects patient identity and medical information.

## 1.3 Core Product Principles

1. Simplicity: The patient interface must be extremely simple.
2. Efficiency: Collect useful history in as few questions as possible.
3. Adaptability: Questions must depend on previous patient responses.
4. Safety: Emergency warning signs must activate clinician-approved safety workflows.
5. Physician oversight: All AI-generated summaries are subject to physician review.
6. Privacy: Patient identity must be separated from AI clinical processing.
7. Standalone operation: No EHR integration is required for the initial release.
8. Extensibility: Architecture should support multiple independent medical practices in the future.

---

# 2\. User Roles

| User Role | Responsibilities |
| --- | --- |
| Administrator | Manage practice settings, users, permissions and security |
| Front Desk Staff | Register patients, generate and send intake links, monitor intake status |
| Nurse | Monitor intake, review submissions and manually stop intake when patient is called in |
| Physician | Review clinical summaries, examine patients and make clinical decisions |
| Patient | Answer AI-generated intake questions |

The initial release should support one medical practice while maintaining an architecture capable of supporting multiple practices in the future.

---

# 3\. Application Workflow

## 3.1 End-to-End Workflow

1. Patient arrives at the medical office.
2. Front desk staff opens the application dashboard.
3. Staff enters:
   - Patient full name.
   - Patient mobile phone number.
4. Staff clicks "Send Intake Link."
5. System creates a unique, secure, temporary intake session.
6. System sends an SMS containing the patient intake link.
7. Patient opens the link using their smartphone.
8. Patient sees the initial free-text question.
9. Patient enters the reason for the visit.
10. AI analyzes the response and generates the next relevant question.
11. Patient answers one question at a time.
12. AI continues asking relevant follow-up questions.
13. Questioning stops when:
    - Sufficient information has been collected.
    - The maximum of 10 questions is reached.
    - Physician or nurse activates "Patient Called In."
    - An emergency warning triggers the approved safety workflow.
    - Patient voluntarily ends the session.
14. AI generates a structured clinical summary using available responses.
15. Summary becomes available in the physician dashboard.
16. Physician reviews the information and discusses relevant findings with the patient.

---

# 4\. Front Desk Dashboard

## 4.1 Patient Registration

The front desk dashboard must provide a simple patient registration screen.

Required fields:

| Field | Type | Required |
| --- | --- | --- |
| Patient Full Name | Text | Yes |
| Mobile Phone Number | Phone | Yes |

No demographic information is required for the AI intake process.

The system must not ask the patient for their age, sex, ethnicity, race, address or other demographic information as part of the initial MVP questionnaire.

If a particular clinical question requires demographic or other patient-specific context, the application should flag the missing information for physician review rather than inventing or assuming it.

## 4.2 Required Actions

- Register patient.
- Generate unique intake session.
- Generate secure temporary URL.
- Send SMS invitation.
- Display SMS delivery status.
- Display intake session status.
- Resend invitation when appropriate.
- Invalidate an active intake link.
- Cancel an intake session.
- View completed intake summaries.

## 4.3 Patient Session Dashboard

Each patient session should display:

- Patient name.
- Masked phone number.
- Session creation time.
- SMS delivery status.
- Number of questions answered.
- Current intake status.
- Session expiration time.
- Completion or termination time.

Example statuses:

- Created
- Link Sent
- Started
- In Progress
- Completed
- Patient Called In
- Emergency Escalation
- Patient Ended
- Expired
- Cancelled

---

# 5\. Secure Temporary Patient Links

## 5.1 Link Generation

Every intake session must receive a unique, unpredictable URL.

Example:

`https://intake.example.com/i/7xK9pQ2m`

Requirements:

- Generate cryptographically secure random tokens.
- Never include patient names or phone numbers in URLs.
- Do not expose medical information through URL parameters.
- Associate each token with a specific intake session.
- Support expiration and immediate revocation.
- Prevent unauthorized access to another patient's session.
- Protect against automated SMS link scanners accidentally consuming a session.
- Prevent session reuse after completion or invalidation.

## 5.2 Link Expiration

The link must remain active only while the patient is expected to complete intake.

The recommended default expiration is 60 minutes, configurable by an administrator.

A link must be invalidated when:

1. Physician or authorized nurse activates "Patient Called In."
2. Staff manually cancels the session.
3. Patient completes intake.
4. Session reaches its configured expiration.
5. An authorized staff member explicitly revokes the link.

The application must distinguish between link expiration and clinical record deletion.

**Important:** Expiring or invalidating a link must never delete already collected patient information.

## 5.3 SMS Requirements

The system must integrate with an SMS provider.

Example message:

"Your medical office has invited you to complete a brief pre-visit questionnaire. Please open the following secure link: \[Unique Link\]."

SMS messages must not contain sensitive medical information.

SMS delivery status should be recorded when supported by the provider.

---

# 6\. Patient Interface

## 6.1 General Requirements

The patient interface must be:

- Mobile-first.
- Responsive.
- Easy to understand.
- Accessible on modern mobile browsers.
- Free of unnecessary navigation.
- Usable without creating an account.
- Usable without installing an application.

The patient must see only one question at a time.

## 6.2 Initial Patient Screen

The first screen must contain:

**Question:**

"What brings you in today?"

**Input:**

A single free-text input box.

**Button:**

Continue

The initial screen must not contain additional medical questionnaires, demographic questions or unnecessary form fields.

## 6.3 Follow-Up Question Screen

After the initial response:

- Display one AI-generated question.
- Prefer multiple-choice answers.
- Display 3–6 choices when appropriate.
- Include "Other" or "Not sure" when clinically appropriate.
- Allow optional free-text clarification.
- Provide a Continue button.
- Display progress, such as Question 3 of 10.
- Save each submitted response securely.

The patient should be able to review and correct previous responses when appropriate.

The AI must account for corrected responses when selecting subsequent questions.

## 6.4 Completion Screen

When intake is complete, display:

"Thank you. Your responses have been submitted to your medical care team. Your physician will review this information with you during your visit."

Do not display an AI-generated diagnosis or treatment recommendation.

---

# 7\. AI Adaptive Questioning Engine

## 7.1 Primary Function

The AI engine is responsible for collecting relevant patient history using adaptive questioning.

It must analyze the patient's initial complaint and all subsequent responses before selecting the next question.

The system should ask only questions that meaningfully improve the physician's understanding of the reported problem.

## 7.2 Questioning Rules

The AI must follow these rules:

1. Ask exactly one question at a time.
2. The first question must always be the patient's free-text reason for visiting.
3. Never exceed 10 total questions, including the initial question.
4. Stop early when sufficient relevant history has been collected.
5. Ask only questions relevant to the reported symptoms.
6. Never repeat a previously answered question.
7. Prefer multiple-choice questions.
8. Include Other or Not sure when appropriate.
9. Never assume missing information.
10. Identify uncertainty explicitly.
11. Follow clinician-approved safety screening rules.
12. If an emergency warning sign is identified, stop routine questioning and activate the appropriate safety instructions.
13. Do not provide a diagnosis to the patient.
14. Generate a structured clinical summary for physician review.

## 7.3 Question Selection Strategy

The AI should:

- Identify the main reason for the visit.
- Identify relevant missing clinical history.
- Prioritize questions based on relevance.
- Avoid redundant questions.
- Avoid asking questions already answered in the initial free-text response.
- Avoid collecting unnecessary medical history.
- Ask clarifying questions when patient responses are ambiguous.
- Identify uncertainty when the patient cannot provide an answer.
- Stop when enough relevant information has been collected.

The AI must not attempt to ask all 10 questions simply because the limit permits it.

## 7.4 Illustrative Question Categories

Depending on the patient's complaint, relevant questions may include:

| Category | Example |
| --- | --- |
| Onset | When did the symptoms begin? |
| Duration | How long have you experienced this? |
| Severity | How severe is the discomfort? |
| Location | Where are you experiencing the symptoms? |
| Frequency | How often does this happen? |
| Progression | Are symptoms improving or worsening? |
| Associated symptoms | Are you experiencing any other symptoms? |
| Previous episodes | Have you experienced this before? |
| Relevant history | Have you experienced a similar problem in the past? |
| Prior actions | Have you tried anything for this problem? |

These are examples, not a fixed questionnaire.

The AI must select only questions appropriate to the patient's reported complaint.

## 7.5 Question Limit Enforcement

The backend must enforce a hard maximum of 10 total questions.

Question counting rules:

- Initial free-text question = Question 1.
- Every subsequent question presented to the patient counts toward the total.
- Changing an answer does not create a new question.
- Repeating or regenerating a question must not allow the system to bypass the limit.
- Once Question 10 is answered, the system must stop routine questioning.

If sufficient information is collected after Question 3, the system should stop after Question 3.

---

# 8\. Staff-Controlled Intake Termination: Patient Called In

## 8.1 Purpose

A physician or authorized nurse must be able to immediately stop an active intake session when the patient is called into the examination room.

This is a mandatory MVP feature.

The patient may have answered only 2–5 questions when the physician is ready to see them.

The staff member must not need to wait for the patient to complete the questionnaire.

## 8.2 Dashboard Control

Provide a prominent button labeled:

**Patient Called In**

The button must be available to authorized physicians and nurses while an intake session is active.

Front desk staff may also receive this permission if configured by the practice administrator.

## 8.3 Behavior When Triggered

When the button is activated:

1. Immediately stop the AI questioning process.
2. Prevent additional questions from being generated or displayed.
3. Invalidate the patient's active intake link.
4. Preserve all previously submitted patient answers.
5. Generate a partial clinical summary using collected information.
6. Identify unanswered questions as "Not Collected."
7. Set session status to `stopped_patient_called_in`.
8. Record the staff member who triggered the action.
9. Record the date and time of termination.
10. Make the clinical summary available in the physician dashboard.

The patient must not lose previously submitted responses.

## 8.4 Confirmation

Before termination, display a simple confirmation:

"Call patient into examination room and stop intake?"

Actions:

- Confirm
- Cancel

Once confirmed, the action must execute immediately.

The backend must make the action idempotent to prevent duplicate requests from producing inconsistent results.

## 8.5 Emergency Priority

If an emergency escalation is active, the Patient Called In action must not clear or dismiss the emergency warning.

The emergency workflow must remain active until appropriately acknowledged and handled according to the practice's approved protocol.

---

# 9\. Emergency Screening and Safety Workflow

## 9.1 Requirements

The application must use clinician-approved safety screening rules.

It must not rely exclusively on general AI reasoning to determine whether a patient may be experiencing an emergency.

## 9.2 Emergency Trigger

If an emergency warning sign is identified:

- Stop routine AI questioning.
- Do not continue the ordinary questionnaire.
- Immediately display the appropriate approved safety instructions.
- Notify designated medical office personnel.
- Record the warning and the patient's relevant response.
- Flag the session for immediate clinical attention.
- Preserve all collected information.

If symptoms suggest an immediate life-threatening emergency, the approved instructions must direct the patient to contact emergency services (911 in the United States), rather than wait for a response from the medical office.

The system must not attempt to diagnose or rule out emergency conditions.

## 9.3 Emergency Status

Use the session status:

`stopped_emergency`

The emergency alert must remain visible to authorized staff until acknowledged through the appropriate workflow.

---

# 10\. AI System Prompt

The following is the baseline system prompt for the AI intake engine.

The prompt must be supplemented by structured clinical safety rules, server-side validation and a strict output schema.

text

```text
You are an AI-assisted primary care patient intake
assistant.

PURPOSE:

Collect structured patient history for review by a
licensed physician.

You do not independently diagnose, prescribe medication,
or recommend treatment.

QUESTIONING RULES:

1. Ask exactly one question at a time.
2. The first question must be the patient's free-text
   reason for visiting.
3. Never exceed 10 total questions, including the
   initial question.
4. Stop early when sufficient relevant history has
   been collected.
5. Ask only questions relevant to the patient's
   reported symptoms.
6. Never repeat a previously answered question.
7. Prefer multiple-choice questions.
8. Include Other or Not sure when appropriate.
9. Never assume missing information.
10. Identify uncertainty explicitly.
11. Follow clinician-approved safety screening rules.
12. If an emergency warning sign is identified,
    stop routine questioning and activate the
    appropriate safety instructions.
13. Do not provide a diagnosis to the patient.
14. Produce a structured clinical summary for
    physician review.

QUESTION SELECTION:

- Review all previous patient responses.
- Identify important missing clinical information.
- Select the single most relevant next question.
- Avoid collecting information that does not materially
  improve the physician's understanding.
- Do not ask questions merely to reach the maximum.
- Never repeat answered questions.
- Stop when sufficient information is collected.

MULTIPLE CHOICE:

Whenever appropriate, provide 3-6 answer choices.
Include Other or Not sure when clinically appropriate.
Allow optional free-text clarification.

SAFETY:

- Use clinician-approved emergency screening rules.
- Do not delay emergency instructions to complete
  additional questions.
- Do not imply that the absence of warning signs means
  the patient is safe.
- Do not independently rule out serious conditions.
- Escalate uncertain safety situations according to
  the approved clinical workflow.

FINAL SUMMARY:

Generate a structured clinical summary containing:

- Chief complaint
- Symptom description
- Onset and duration
- Severity, if provided
- Associated symptoms
- Relevant positive findings
- Relevant negative findings
- Relevant patient-reported history
- Missing information
- Uncertainties
- Safety screening results
- Questions and answers collected
- Physician review notes

Do not invent clinical information.

Do not provide a diagnosis to the patient.

OUTPUT:

Return valid JSON matching the application's
required response schema.

Do not return additional conversational text.
```

---

# 11\. AI JSON Response Schema

All AI responses must use structured JSON.

The backend must validate the response before sending it to the patient interface.

## 11.1 In-Progress Response

Example:

json

```json
{
  "status": "in_progress",
  "question_number": 2,
  "maximum_questions": 10,
  "question": {
    "text": "When did your symptoms begin?",
    "type": "multiple_choice",
    "options": [
      "Today",
      "1-3 days ago",
      "4-7 days ago",
      "1-4 weeks ago",
      "More than a month ago",
      "Not sure",
      "Other"
    ],
    "allow_other_text": true
  },
  "safety": {
    "warning_detected": false,
    "escalation_required": false,
    "instruction_code": null
  },
  "completion": {
    "sufficient_information": false,
    "reason": null
  }
}
```

## 11.2 Completed Response

Example:

json

```json
{
  "status": "completed",
  "question_number": 5,
  "maximum_questions": 10,
  "question": null,
  "safety": {
    "warning_detected": false,
    "escalation_required": false,
    "instruction_code": null
  },
  "completion": {
    "sufficient_information": true,
    "reason": "Sufficient preliminary history collected."
  },
  "clinical_summary": {
    "chief_complaint": "Patient reports recurring headaches.",
    "symptom_description": "Intermittent headaches.",
    "onset_and_duration": "Several days.",
    "severity": "Not provided",
    "associated_symptoms": [],
    "relevant_positive_findings": [],
    "relevant_negative_findings": [],
    "patient_reported_history": [],
    "missing_information": [
      "Headache severity"
    ],
    "uncertainties": [
      "Exact onset and frequency not established."
    ],
    "safety_screening": "No warning signs identified by the configured screening questions. This does not rule out serious illness.",
    "physician_review_notes": [
      "Clarify severity, frequency, and associated symptoms."
    ]
  }
}
```

## 11.3 Patient Called In Response

Example:

json

```json
{
  "status": "stopped_patient_called_in",
  "question_number": 4,
  "maximum_questions": 10,
  "question": null,
  "termination": {
    "reason": "patient_called_in",
    "triggered_by_role": "nurse",
    "timestamp": "2026-11-27T13:30:00Z"
  },
  "completion": {
    "sufficient_information": false,
    "reason": "Intake stopped by authorized clinical staff."
  },
  "clinical_summary": {
    "chief_complaint": "Patient-reported complaint.",
    "symptom_description": "Information collected so far.",
    "missing_information": [
      "Additional symptom clarification not collected."
    ],
    "uncertainties": [
      "History is incomplete because patient was called into the examination room."
    ],
    "physician_review_notes": [
      "Continue history collection during the office visit."
    ]
  }
}
```

The actual implementation must define a strict JSON Schema, validate all enumerated statuses and fields, and reject malformed AI output.

The backend must control question numbering, staff termination, session status, and timestamps rather than trusting AI-generated values for these fields.

---

# 12\. Clinical Summary and Physician Dashboard

## 12.1 Purpose

Provide physicians with a concise and organized patient history before or during the office visit.

The summary must distinguish between:

- Information reported by the patient.
- Information not collected.
- Relevant positive findings.
- Relevant negative findings.
- Uncertain or ambiguous responses.
- Safety warnings.
- AI-generated administrative observations.

The summary must never present an unconfirmed AI inference as an established clinical fact.

## 12.2 Clinical Summary Fields

| Field | Description |
| --- | --- |
| Chief Complaint | Primary reason for visit |
| Symptom Description | Patient's description |
| Onset | When symptoms began |
| Duration | How long symptoms have been present |
| Severity | Reported symptom severity |
| Location | Relevant symptom location |
| Associated Symptoms | Additional reported symptoms |
| Positive Findings | Relevant symptoms reported as present |
| Negative Findings | Relevant symptoms explicitly denied |
| Relevant History | History reported by patient |
| Missing Information | Information not collected |
| Uncertainties | Ambiguous or unclear responses |
| Safety Screening | Results of configured screening |
| Question History | All questions and answers |
| Physician Review Notes | Areas requiring further discussion |

## 12.3 Physician Dashboard Features

- View active patient intakes.
- View completed patient intakes.
- View patient-called-in sessions.
- View emergency alerts.
- Review original patient responses.
- Review AI-generated clinical summaries.
- Add physician notes.
- Mark summary as reviewed.
- Record review timestamp and reviewer.
- View intake session history.

## 12.4 Review Status

Use these review statuses:

- Awaiting Review
- Reviewed
- Follow-up Required

The AI-generated summary must remain distinguishable from physician-authored notes.

The application must not automatically convert the AI summary into a confirmed diagnosis or finalized medical record.

---

# 13\. Patient Identity Separation and Data Privacy

## 13.1 Design Objective

The front desk must know which patient submitted the intake, but the AI processing component should not receive the patient's name or phone number.

Implement pseudonymization by separating identity information from clinical intake data.

## 13.2 Recommended Architecture

### Identity Database

Stores:

- Patient name.
- Patient phone number.
- Internal patient/session association.
- Session status.
- Practice identifier.

Access restricted to authorized application components and staff.

### Clinical Data Store

Stores:

- Random session identifier.
- Patient complaint.
- Questions.
- Responses.
- Clinical summary.
- Safety screening results.
- Timestamps.

Do not include patient names or phone numbers.

### AI Processing

The AI provider should receive:

- Random session identifier only when necessary.
- Patient complaint.
- Relevant question history.
- Previous answers.
- Clinician-approved safety screening context.

Do not send direct patient identifiers.

## 13.3 Important Privacy Considerations

This design provides pseudonymization, not guaranteed anonymity.

Patient-entered free text may contain identifying information.

The application should implement appropriate identifier detection and minimization before AI processing.

AI provider agreements, data retention settings, model training restrictions, and applicable HIPAA requirements must be reviewed before production use.

---

# 14\. Standalone Application Architecture

## 14.1 Architecture Decision

The first release will be a completely standalone application.

No EHR integration is required.

The application must independently manage:

- Staff accounts.
- Patient identity records.
- Intake sessions.
- Patient responses.
- AI processing.
- Clinical summaries.
- Physician review.
- Session expiration.
- Audit history.

The architecture should be integration-ready but must not depend on external EHR systems.

## 14.2 Recommended Technology Stack

| Component | Recommended Technology |
| --- | --- |
| Frontend | Next.js / React |
| UI Framework | Tailwind CSS |
| Backend | Next.js API or Node.js |
| Database | PostgreSQL |
| Authentication | Secure staff authentication |
| AI | HIPAA-eligible AI service with appropriate BAA |
| SMS | HIPAA-appropriate SMS provider |
| Hosting | HIPAA-eligible cloud infrastructure |
| Security | Encryption, role-based access and audit logging |

These are recommended technologies, not mandatory vendor selections.

All applicable vendors must be evaluated for contractual, technical and regulatory suitability before production deployment.

## 14.3 High-Level Architecture

mermaid

```mermaid
flowchart TD
    A[Front Desk Dashboard] --> B[Backend API]
    B --> C[Identity Database]
    B --> D[Secure Session Manager]
    D --> E[SMS Provider]
    E --> F[Patient Mobile Browser]
    F --> G[Patient Intake Interface]
    G --> B
    B --> H[AI Question Engine]
    H --> I[Clinical Data Store]
    I --> J[Physician Dashboard]
    C --> J
    J --> K[Physician Review]
```

## 14.4 AI Processing Workflow

1. Patient submits initial complaint.
2. Backend validates the session token.
3. Backend retrieves the clinical session.
4. Backend sends the relevant clinical history to the AI service.
5. AI returns one proposed follow-up question or a completion response.
6. Backend validates the AI response.
7. Backend enforces the 10-question limit.
8. Frontend displays the next question.
9. Patient submits an answer.
10. Process repeats until a stop condition occurs.
11. Clinical summary is generated.
12. Summary is saved and made available to authorized staff.

The backend must remain responsible for enforcing question limits, permissions, expiration, session status and emergency escalation.

---

# 15\. Session Status and State Management

The application must use the following session statuses:

| Status | Description |
| --- | --- |
| `created` | Session created |
| `link_sent` | SMS invitation submitted |
| `in_progress` | Patient answering questions |
| `completed` | AI determined sufficient history collected or question limit reached |
| `stopped_patient_called_in` | Physician or nurse stopped intake |
| `stopped_emergency` | Emergency workflow activated |
| `stopped_by_patient` | Patient voluntarily ended intake |
| `expired` | Session expired |
| `cancelled` | Authorized staff cancelled session |

All status transitions must be validated by the backend.

A terminal status must prevent additional patient responses or AI questioning.

Emergency alerts must remain active until appropriately acknowledged through the clinical workflow.

---

# 16\. Database Requirements

The application should use PostgreSQL.

Recommended primary entities:

## 16.1 Practices

- id
- practice\_name
- configuration
- created\_at

## 16.2 Staff Users

- id
- practice\_id
- name
- email
- role
- authentication\_reference
- active
- created\_at

## 16.3 Patient Identity

- id
- practice\_id
- patient\_name
- phone\_number
- created\_at

## 16.4 Intake Sessions

- id
- practice\_id
- patient\_id
- secure\_token\_hash
- status
- current\_question\_number
- maximum\_questions
- created\_at
- started\_at
- completed\_at
- expires\_at
- terminated\_by
- termination\_reason

## 16.5 Intake Questions

- id
- session\_id
- question\_number
- question\_text
- question\_type
- answer\_options
- created\_at

## 16.6 Intake Responses

- id
- session\_id
- question\_id
- response\_value
- additional\_text
- submitted\_at

## 16.7 Clinical Summaries

- id
- session\_id
- summary\_json
- review\_status
- reviewed\_by
- reviewed\_at
- created\_at

## 16.8 Safety Alerts

- id
- session\_id
- alert\_type
- triggering\_response
- alert\_status
- acknowledged\_by
- acknowledged\_at
- created\_at

## 16.9 Audit Logs

- id
- practice\_id
- user\_id
- session\_id
- action
- timestamp
- metadata

Database permissions must enforce practice-level data separation.

Patient identity records must be logically separated from clinical intake records.

---

# 17\. Security and HIPAA Requirements

The application processes protected health information (PHI).

Security and compliance must be included in the initial architecture.

Requirements:

- HTTPS/TLS encryption.
- Encryption at rest.
- Secure staff authentication.
- Role-based access control.
- Practice-level data isolation.
- Secure session tokens.
- Link expiration and revocation.
- Protection against unauthorized access.
- Audit logging.
- Secure backups.
- No PHI in URLs.
- No sensitive patient information in application logs.
- Data retention and deletion policies.
- Vendor security assessment.
- Appropriate Business Associate Agreements (BAAs).
- Incident response procedures.
- HIPAA administrative, technical and physical safeguards.

The application must not be represented as HIPAA compliant solely because it uses an encrypted database or a HIPAA-capable AI service.

The medical practice and applicable vendors must satisfy their respective legal and operational obligations.

---

# 18\. Non-Functional Requirements

| Requirement | Target |
| --- | --- |
| Responsive Design | Mobile, tablet and desktop |
| Browser Support | Current Chrome, Safari and Edge |
| Page Load | Target under 3 seconds |
| AI Response | Target under 10 seconds under normal conditions |
| Question Limit | Hard maximum of 10 |
| Question Display | One at a time |
| Availability | Target 99.9% |
| Accessibility | WCAG 2.2 AA target |
| Data Encryption | In transit and at rest |
| Session Security | Secure tokens and expiration |
| Data Integrity | Prevent duplicate submissions and inconsistent state |
| Scalability | Support future multi-practice deployment |

---

# 19\. MVP Development Scope

The initial release should focus on the essential workflow.

## Phase 1: Standalone MVP

### Front Desk

- Staff login.
- Patient registration.
- Patient name and phone number.
- Unique temporary link generation.
- SMS sending.
- Session status monitoring.

### Patient Intake

- Temporary link validation.
- Mobile-responsive interface.
- Initial free-text question.
- AI adaptive questioning.
- Multiple-choice answers.
- Optional free-text clarification.
- Maximum 10 questions.
- Early completion.
- Completion confirmation.

### Staff Controls

- Patient Called In button.
- Immediate session termination.
- Link invalidation.
- Partial summary generation.
- Session cancellation.

### AI

- Adaptive question generation.
- Structured JSON responses.
- Question counting.
- Duplicate-question prevention.
- Completion determination.
- Clinical summary generation.
- Uncertainty identification.
- Clinician-approved safety screening integration.

### Physician Dashboard

- Active intakes.
- Completed intakes.
- Patient-called-in sessions.
- Clinical summary.
- Original patient responses.
- Safety alerts.
- Physician review notes.
- Review status.

### Security

- Staff authentication.
- Role-based access.
- Patient identity separation.
- Encryption.
- Session expiration.
- Audit logging.

## Phase 2: Workflow Improvements

- Configurable practice settings.
- Enhanced physician and nurse permissions.
- Improved emergency escalation workflows.
- Intake history and reporting.
- Advanced audit reporting.
- Improved patient response correction.
- Operational monitoring.

## Phase 3: Future Enhancements

- EHR integration.
- FHIR interoperability.
- Additional practice locations.
- Subscription billing.
- Multi-practice administration.
- Practice-specific intake configurations.
- Advanced analytics.

EHR integration is explicitly outside the initial MVP scope.

---

# 20\. MVP Acceptance Criteria

The initial application is ready for controlled pilot testing when all of the following are satisfied.

## Front Desk

- [ ]Staff can log in securely.
- [ ]Staff can enter patient name and phone number.
- [ ]System generates a unique temporary URL.
- [ ]SMS invitation is sent.
- [ ]Staff can view delivery and intake status.
- [ ]Staff can invalidate or cancel an intake session.

## Patient Interface

- [ ]Patient can open the link without creating an account.
- [ ]Patient sees only the initial free-text question.
- [ ]Patient can submit the reason for the visit.
- [ ]AI generates relevant follow-up questions.
- [ ]Only one question appears at a time.
- [ ]Multiple-choice answers work.
- [ ]Other and Not sure options are supported when appropriate.
- [ ]Patient can correct previous answers.
- [ ]Patient receives a completion confirmation.

## AI

- [ ]AI asks no more than 10 total questions.
- [ ]AI can stop before reaching 10 questions.
- [ ]AI avoids repeating answered questions.
- [ ]AI asks only relevant follow-up questions.
- [ ]AI identifies missing information.
- [ ]AI identifies uncertainty.
- [ ]AI does not present diagnoses or treatments to patients.
- [ ]AI produces a structured clinical summary.
- [ ]Backend independently validates AI responses and enforces limits.

## Patient Called In

- [ ]Physician can activate Patient Called In.
- [ ]Authorized nurse can activate Patient Called In.
- [ ]Action is available during active intake.
- [ ]AI questioning stops immediately.
- [ ]Patient link is invalidated.
- [ ]Collected responses are preserved.
- [ ]Partial clinical summary is generated.
- [ ]Unanswered questions are marked Not Collected.
- [ ]Session status becomes `stopped_patient_called_in`.
- [ ]Staff identity and timestamp are recorded.
- [ ]Duplicate requests do not produce inconsistent results.
- [ ]Emergency escalation cannot be silently dismissed.

## Physician

- [ ]Physician can view completed sessions.
- [ ]Physician can view patient-called-in sessions.
- [ ]Physician can review all patient answers.
- [ ]Physician can view clinical summaries.
- [ ]Physician can add notes.
- [ ]Physician can mark summaries as reviewed.
- [ ]AI-generated information is distinguishable from physician-authored information.

## Privacy and Security

- [ ]Patient identity is separated from AI clinical processing.
- [ ]Direct identifiers are not included in AI requests.
- [ ]Session links expire or are invalidated appropriately.
- [ ]Unauthorized sessions cannot access patient information.
- [ ]Data is encrypted in transit and at rest.
- [ ]Access is recorded in audit logs.
- [ ]Applicable privacy and security requirements have been reviewed before production deployment.

---

# 21\. Product Design Guidelines

The application should prioritize simplicity over feature density.

## Front Desk

A straightforward dashboard with:

- New Patient Intake button.
- Patient registration.
- Active intake list.
- Completed intake list.
- Patient status indicators.

## Patient

A clean mobile interface with:

- One question at a time.
- Large multiple-choice buttons.
- Simple text entry.
- Progress indicator.
- Continue button.

## Physician

A clean dashboard with:

- Patient intake summary.
- Original answers.
- Missing information.
- Safety alerts.
- Physician notes.
- Review action.
- Patient Called In control for active sessions.

Avoid unnecessary charts, complicated navigation, and features unrelated to the primary intake workflow.

---

# 22\. Final Product Definition

The initial product is a standalone AI-assisted primary care patient intake application.

Its primary workflow is:

1. Front desk enters patient name and phone number.
2. System texts a temporary secure intake link.
3. Patient opens the link.
4. Patient describes the reason for visiting.
5. AI asks relevant follow-up questions, one at a time.
6. AI stops early when sufficient information is collected, or after a maximum of 10 questions.
7. Physician or nurse can manually stop intake using Patient Called In.
8. Emergency warning signs activate a separate safety workflow.
9. System generates a structured clinical summary.
10. Physician reviews the summary and discusses it with the patient.

The application will initially operate independently, without EHR integration.

The architecture should support future deployment to multiple independent primary care practices while maintaining strict separation of patient records and practice data.

**Primary measure of success:** Collect useful, relevant patient history in approximately 3–7 questions when possible, never exceed 10 questions, and provide physicians with a concise and accurate clinical summary before or during the patient visit.

The application is a clinical information collection and physician-support tool, not an autonomous diagnostic system.

## Final implementation recommendations

Three decisions are now established:

- Standalone first: No EHR integration in the MVP.
- Staff-controlled termination: Physician or authorized nurse can stop intake immediately using Patient Called In.
- Privacy separation: Patient identity remains in the application database, while AI processing receives pseudonymized clinical information.

One additional point I would preserve during development: the 10-question limit and Patient Called In control must be enforced by the backend, not just by the AI prompt. This prevents unexpected AI behavior from creating an endless questionnaire or continuing after the patient has been called into the examination room.

# 23. Multi-Tenant Cloud Architecture

## 23.1 General Requirement

The application must support multiple independent medical practices through a centrally hosted cloud-based SaaS (Software as a Service) platform.

The system must use a multi-tenant architecture.

Each medical practice is considered a separate tenant.

The initial deployment may serve one practice, but the architecture must support onboarding additional practices without deploying a separate application instance for each practice.

## 23.2 Tenant Isolation

Each practice must have its own logically isolated:

- Staff accounts
- Patient identity records
- Patient intake sessions
- Clinical questions and responses
- Clinical summaries
- Physician notes
- Safety alerts
- Practice configurations
- Audit records

Every practice-owned database record must be associated with a valid practice identifier (`practice_id`).

The backend and database must enforce tenant isolation.

A user belonging to one practice must never access another practice's data unless explicitly authorized through a separately defined administrative process.

## 23.3 Practice Administration

Each practice must have an authorized practice administrator.

Practice administrators can:

- Manage their practice profile.
- Invite and deactivate staff users.
- Assign staff roles.
- Configure intake session expiration.
- Configure approved practice workflows.
- View practice-specific usage reports.
- Manage practice-specific SMS settings where supported.

## 23.4 Platform Administration

The platform owner must have a separate platform administration interface.

Platform administrator capabilities:

- Create and activate medical practices.
- Deactivate or suspend practices.
- Manage subscription plans.
- Monitor platform usage.
- Monitor application health.
- Manage system-wide configuration.
- Review operational errors.
- Manage customer support requests.

Platform administrators must not automatically receive access to patient clinical information.

Any exceptional access to PHI must require appropriate authorization, a defined purpose, limited duration, and audit logging.

## 23.5 Multi-Tenant Authentication

Every staff account must be associated with one or more authorized practices.

Authentication and authorization must verify:

- User identity.
- User role.
- Practice membership.
- Practice status.
- Requested resource ownership.

Users with access to multiple practices must explicitly select their active practice context.

## 23.6 Cloud Deployment

The application must be deployed to a centralized cloud environment.

Requirements:

- Support multiple independent medical practices.
- Provide centralized application updates.
- Provide centralized monitoring.
- Provide automated encrypted backups.
- Support horizontal application scaling.
- Support secure database scaling.
- Maintain tenant-level data isolation.
- Support disaster recovery.
- Support centralized security monitoring.

All hosting and supporting services that process PHI must be appropriately configured and contractually suitable for the healthcare environment.

## 23.7 Tenant Data Security

Implement:

- PostgreSQL Row-Level Security (RLS) or equivalent database isolation.
- Tenant-aware backend authorization.
- Practice-scoped database queries.
- Tenant-aware audit logs.
- Automated cross-tenant access testing.
- Secure backup and recovery procedures.

Tenant identifiers must be derived from authenticated server-side context, not trusted solely from client-submitted requests.

## 23.8 Future Subscription Support

The architecture should support future SaaS subscription management.

Potential subscription features:

- Trial accounts.
- Monthly subscriptions.
- Annual subscriptions.
- Practice-level usage limits.
- Staff account limits.
- Intake session limits.
- Subscription status.
- Billing history.

Subscription billing is outside the initial MVP scope but should be supported by the architecture.

## 23.9 Scalability

The system should initially support a small number of practices but be architected to accommodate future growth.

The application must not require separate source code or separate application deployments for individual practices.

Practice-specific settings should be configurable rather than hardcoded.

## 23.10 Initial Deployment Strategy

The first production deployment may serve one medical practice.

However, the database schema, authentication, authorization, session management, and application architecture must be multi-tenant from the beginning.

Migrating from a single-practice architecture to multi-tenant architecture after launch is not an acceptable planned development approach.

# 24. Application Structure and Role-Based User Interfaces

## 24.1 General Requirement

The application must be developed as one unified web application
with separate user interfaces based on user roles.

The system must not require separate application deployments
for front desk staff, nurses, physicians, or patients.

Each role must have its own dashboard, navigation, and
permitted functionality.

## 24.2 User Interfaces

The application must provide:

1. Front Desk Dashboard
2. Nurse Dashboard
3. Physician Dashboard
4. Patient Intake Interface
5. Practice Administrator Dashboard
6. Platform Administrator Dashboard

## 24.3 Role-Based Access Control

The backend must enforce role-based permissions.

Users must only access functionality and information
authorized for their role and practice.

UI visibility alone must not be considered an access
control mechanism.

## 24.4 Shared Application Services

All user interfaces must use the same underlying:

- Backend APIs
- Database
- Patient records
- Intake session management
- AI question engine
- SMS services
- Authentication and authorization services
- Audit logging system

## 24.5 Patient Interface

The patient interface must use a separate temporary
token-based access mechanism.

Patients must not need staff accounts.

Patient tokens must only provide access to the specific
intake session associated with that token.

Patients must never have access to staff dashboards,
other patient records, or administrative functions.

## 24.6 Multi-Tenant Compatibility

All role-based interfaces must support multiple
independent medical practices.

User permissions must be scoped to authorized practices.

The application must enforce tenant isolation
at the backend and database levels.
# PrimaryCare Intake: AI-assisted patient intake (SRS v2.1 MVP)

A multi-tenant web application. Front desk staff text a patient a secure link. The patient answers a short adaptive questionnaire on their phone, one question at a time and at most 10 questions. Nurses and physicians then get a structured pre-visit summary. Deterministic red-flag rules stop the questionnaire and show approved emergency instructions whenever a warning sign appears.

> **Status: engineering MVP. It is not cleared for real patients.** The safety rules, the fallback question bank, and the emergency, SMS and disclosure wording are **DRAFT** and need clinical, legal and compliance sign-off (SRS §24). Use synthetic data only until that sign-off happens, along with BAAs, a security review and a pilot plan.

## Quick start

Requires Node.js 20.12 or newer (22 recommended).

> On Windows, if PowerShell says "running scripts is disabled", use `npm.cmd` instead of `npm` (for example `npm.cmd start`), or run the scripts with `node` directly.

```powershell
npm install
npm run seed:demo   # synthetic demo practice + one user per role (development only)
npm start           # http://localhost:3000
```

| App | URL | Demo login |
|---|---|---|
| Staff (front desk, nurse, physician, practice admin) | http://localhost:3000/staff/ | `frontdesk@demo.test`, `nurse@demo.test`, `physician@demo.test`, `admin@demo.test` |
| Platform admin | http://localhost:3000/platform/ | `platform@demo.test` |
| Dev SMS outbox (shows patient links) | http://localhost:3000/dev/outbox | — |

Every demo account uses the password `DemoPassword123`. MFA is mandatory. To get a current code:

```powershell
npm run totp -- nurse@demo.test
```

Running `npm run totp` with no argument prints codes for every demo account.

**Demo walkthrough**
1. Sign in as front desk and start an intake. Use any valid US mobile number, for example `(312) 482-1234`. Numbers ending in `0000` simulate a failed delivery.
2. Open `/dev/outbox` and open the patient link in a private window or on a phone. Accept the notice and enter the last 4 digits of the phone number.
3. Answer the questions. To exercise the safety stop, type "chest pain and sweating".
4. Sign in as nurse or physician in another browser to see live status, alerts, the summary, notes and review.

Without `npm run seed:demo`, the server prints a one-time **bootstrap token**. Use it at `/platform/` to create the first platform admin, then onboard practices and invite their admins.

## Commands

| Command | Purpose |
|---|---|
| `npm start` / `npm run dev` | Run the server (`dev` restarts on file changes) |
| `npm test` | Unit tests plus end-to-end API tests on an in-memory database |
| `npm run eval` | Golden-set evaluation: safety-rule recall, injection, duplicates, validation, redaction, provider validity (§8.11) |
| `npm run seed:demo` | Synthetic demo data. Refuses to run in production. |
| `npm run totp -- <email or base32 secret>` | Print a current MFA code (development helper) |

## Deployment

Click-to-deploy to a Google Compute Engine e2-micro (Debian) with GitHub Actions: see [deploy/README.md](deploy/README.md). Pushes never deploy.

## Configuration

Everything is optional in development. See [.env.example](.env.example).

- **Database:** the default is embedded **PGlite** (PostgreSQL compiled to WASM) in `./data/pglite`, so nothing needs installing. Set `DATABASE_URL` to use a real PostgreSQL 15+ server. On first run the app creates its schemas, row-level security policies and the non-superuser `pca_app` role.
- **AI:** with no AI credentials, a deterministic offline **mock** provider is used, which suits demos and tests. Pick a real provider with `AI_PROVIDER`:

  | `AI_PROVIDER` | Credentials | `AI_MODEL` |
  |---|---|---|
  | `anthropic` | `ant auth login` or `ANTHROPIC_API_KEY` | optional, default `claude-opus-5-5` (effort `AI_EFFORT`, default `low`) |
  | `openai` | `OPENAI_API_KEY` (`OPENAI_BASE_URL` for Azure OpenAI or a compatible server) | **required**: a model that supports `json_schema` Structured Outputs |
  | `gemini` | `GEMINI_API_KEY` | **required**: a model that supports `responseJsonSchema` |

  Every provider gets the same de-identified text, prompts and output schema, and every response goes through the same local validation, safety rules and fallbacks. If a provider fails or refuses, patients get the fallback questions and clinicians get the template summary. Production AI calls need a BAA and must use an approved HIPAA-eligible configuration (§8.10, §14.5); OpenAI and Google each offer their own BAA programmes for eligible services. The usage cost estimate in the platform admin only knows Claude prices, so it shows $0 for other models.
- **SMS:** the default `console` provider records messages at `/dev/outbox` and simulates delivery receipts. `SMS_PROVIDER=twilio` sends real texts and verifies webhook signatures at `/webhooks/sms/status` and `/webhooks/sms/inbound`. Inbound STOP, START and HELP are handled there.
- **Secrets:** in production, `TOKEN_PEPPER` and `FIELD_ENCRYPTION_KEY` are required. In development they are generated into `./data/dev-secrets.json`, which is gitignored.

## De-identification before AI calls

The AI provider never receives what the patient typed as-is. Before every AI call the server rewrites each answer to remove HIPAA Safe Harbor identifiers while keeping the clinical meaning:

| Patient wrote | Sent to the AI |
|---|---|
| "cough since March 3rd" | "cough since [8 days before the visit]" |
| "I am 92 years old" | "90 or more years old" |
| "my husband Dave drove me" | "my husband [NAME] drove me" |
| "I teach at Lincoln Elementary School in Springfield" | "I teach at [SCHOOL] in [CITY]" |
| phone, email, address, ZIP, record/member/policy numbers, URLs, social handles | [PHONE], [EMAIL], [ADDRESS], [ZIP CODE], [ID NUMBER], ... |

States, countries, years and relative times ("3 days ago") are kept, since Safe Harbor allows them and they matter clinically. Clinicians always see the original answers; summaries mark that identifiers were removed before AI processing.

- **Rules** ([src/lib/deid.js](src/lib/deid.js)) always run on this server. `npm run eval` reports how they do on the synthetic test sets in `test/fixtures/`. On a held-out set written separately from the rules, they caught 19 of 22 identifiers on first run. The misses were then fixed, so treat that set as seen.
- **Optional NER model** ([src/lib/ner.js](src/lib/ner.js)) runs after the rules to catch names, brands and places that rules can't know, for example "drive for Uber". Run it on your own infrastructure so raw text never leaves it:
  - **Microsoft Presidio** (MIT licence; built-in support, the easiest option). Run `docker run -d -p 5002:3000 mcr.microsoft.com/presidio-analyzer:latest` and set `DEID_NER_URL=http://localhost:5002`.
  - **For clinical text**, configure Presidio with a transformer model trained for medical de-identification, such as `obi/deid_roberta_i2b2` or `StanfordAIMI/stanford-deidentifier-base` on Hugging Face (check each model's licence). Labels such as PATIENT, DOCTOR, HOSPITAL and CITY are already mapped.
  - If the model is configured but unreachable, the AI call is **skipped** (`DEID_NER_REQUIRED=true`, the default). The fallback questions and template summary are used instead, so rules-only text is never sent.
- **Limits:** no automated method catches every identifier in free text. This greatly reduces risk but is not a legal guarantee of HIPAA de-identification. To rely on it without a BAA with the AI provider, have the process assessed under HIPAA's Expert Determination method, and get advice from a healthcare privacy attorney. It does not change your company's own HIPAA obligations as a business associate of the practices.

## Subscriptions and billing

- **Free trial:** every new practice starts on a free trial (30 days by default). Every staff role sees a banner with the days remaining. Practice admins also see a prompt to add a payment method.
- **Automatic subscription:** when the trial ends, the practice moves to a monthly subscription on its own. With a card on file the status becomes **Subscribed**. Without one it becomes **Payment needed**, and the practice admin is prompted to add a card. Billing never blocks intakes or safety features; suspending a practice stays a manual platform-admin decision.
- **Active patients:** a distinct patient who verified and started at least one intake in the current billing cycle. During the trial, the cycle is the trial period; after that, cycles are monthly from the trial end date. Usage is recorded as ids only (no PHI) and survives clinical data retention purges.
- **Charges:** when each paid cycle closes, the practice is invoiced *base fee + price × active patients* and the saved card is charged. A declined payment shows up as a failed invoice. The practice admin can update the card (the failed invoice is then retried automatically) or click **Retry payment**.
- **Platform admin** (`/platform/` → *Subscriptions and active patients*): per-practice status, trial days left, current cycle, active patients and estimated charge. The platform admin can **extend a practice's trial** (any time before its first paid cycle) and set the trial length and prices.
- **Practice admin** (`/staff/` → *Practice admin* → *Subscription and billing*): status, cycle, active patients, estimated charge, payment method and invoices.
- **Payment provider:** **Stripe**. Cards are entered only on Stripe's hosted Checkout page, so card data never reaches this server. Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, and point a Stripe webhook at `/webhooks/billing/stripe` with the events `checkout.session.completed`, `invoice.paid` and `invoice.payment_failed`. Without Stripe keys in development, a **payment simulator** stands in for the card page and offers "a working test card" or "a card that will be declined"; no real card is used. In production, billing stays disabled until Stripe is configured.
- **Placeholder prices:** the defaults ($2.00 per active patient, $0 base fee) are placeholders. Set real prices in the platform console.

## Architecture

```
public/            static UIs (no framework, strict CSP, no inline script/style)
  patient/         mobile-first intake flow
  staff/           front desk / clinical / practice-admin SPA (SSE live updates)
  platform/        platform-admin console
src/
  server.js        Express 5 app, security headers, routing
  config.js        configuration and limits
  db/              schema.sql (core / identity / clinical schemas, RLS), roles.sql, migrations
  auth/            password + TOTP MFA, server-side sessions, CSRF, RBAC
  routes/          patient, staff, clinical, admin, platform, webhooks
  services/        sessions (state machine), intake, summaries, notifications, sms, jobs, billing, payments
  safety/          deterministic red-flag rules + engine (versioned)
  ai/              prompts, JSON schemas, validation, question engine, summary, providers, fallback bank
  lib/             crypto, audit (hash chain), de-identification (deid.js, ner.js), phone, rate limiting, http helpers
scripts/           seed-demo, totp, eval
test/              unit + integration tests (node:test)
```

**Key design points**
- **Tenant isolation:** every tenant table has `practice_id` and `FORCE ROW LEVEL SECURITY`. Each transaction runs as the non-superuser `pca_app` role with `app.practice_id` taken from the authenticated session, never from client input.
- **Identity separation:** names, phone numbers and dates of birth live in the `identity` schema. Phone and DOB are encrypted with AES-256-GCM, and phone lookups use an HMAC. Clinical data lives in `clinical`, with no cross-schema foreign keys. The AI only receives pseudonymous, redacted answers.
- **Patient links:** links carry 128-bit random tokens, stored only as HMAC-SHA256 hashes. A link is bound to the first verified device and is revoked on resend or termination. Verification locks after 5 failures in 15 minutes.
- **The backend enforces every rule:** the 10-question limit, at least 2 follow-ups, schema and semantic validation (no diagnosis, treatment, demographics or sensitive topics; no compound or leading questions; 3–7 options), and duplicate rejection at 0.90 similarity. After invalid output there are at most 2 retries, then the clinician-approved fallback bank takes over. AI calls run outside database transactions and are versioned, so a late result is discarded.
- **Safety:** deterministic rules with negation handling run on every answer **before** any AI call. A trigger stops the session, shows the approved instructions and creates an alert. Alerts go through acknowledge and resolve, and escalate after 2 minutes and then every 5 minutes. "Patient Called In" never overrides an emergency status.
- **Summaries:** schema-validated, with provenance to answer IDs, "Not collected" for gaps, and explicit D2 gaps (age/sex, medications, allergies). If the AI fails, a deterministic template summary is produced instead, so every ended session gets one. Each version is immutable once reviewed, and clinician notes are stored and shown separately from AI content.
- **Audit:** an append-only log, hash-chained and tamper-evident. A database trigger blocks UPDATE and DELETE. The chain is verified on the platform health page.
- **Jobs:** expiry, guaranteed summaries, alert escalation, retention purge (honouring legal holds), break-glass expiry, dead-letter capture and job heartbeats.

## Known limitations and deviations

- **Single instance.** Rate limits, the SSE fan-out and the in-flight AI guard live in process memory. Scaling out needs Redis or Postgres LISTEN/NOTIFY.
- **Duplicate detection** uses lexical vectors, not embeddings, because no BAA-covered embedding service is configured. `similarity()` in `src/ai/validate.js` is the seam for plugging one in.
- **Invitations and escalations aren't delivered by email.** Invite links appear in the admin UI, and escalations go to an outbox shown at `/dev/outbox`. Hook up an email or paging provider before a pilot.
- **Draft clinical content:** `src/safety/rules.js`, `src/ai/fallbackQuestions.js` and the patient-facing wording all need clinical governance approval. The golden set in `scripts/eval.js` is a starting point for clinicians to own.
- **PGlite** is meant for development and demos. Use managed PostgreSQL in production, with encryption at rest, backups and PITR (§16.6).
- **No EHR integration, payments, Spanish UI, or demographics/medications/allergies collection** (out of scope for the MVP per the SRS).

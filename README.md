# PrimaryCare Intake: AI-assisted patient intake (SRS v2.1 MVP)

A multi-tenant web application. Front desk staff text a patient a secure link. The patient answers a short adaptive questionnaire on their phone, one question at a time and at most 10 questions. Nurses and physicians then get a structured pre-visit summary. Deterministic red-flag rules stop the questionnaire and show approved emergency instructions whenever a warning sign appears.

> **Status: engineering MVP. It is not cleared for real patients.** The safety rules, the fallback question bank, and the emergency, SMS and disclosure wording are **DRAFT** and need clinical, legal and compliance sign-off (SRS §24). Use synthetic data only until that sign-off happens, along with BAAs, a security review and a pilot plan.

## Quick start

Requires Node.js 20.12 or newer (22 recommended).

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
| `npm test` | Unit tests plus end-to-end API tests on an in-memory database (36 tests) |
| `npm run eval` | Golden-set evaluation: safety-rule recall, injection, duplicates, validation, redaction, provider validity (§8.11) |
| `npm run seed:demo` | Synthetic demo data. Refuses to run in production. |
| `npm run totp -- <email or base32 secret>` | Print a current MFA code (development helper) |

## Configuration

Everything is optional in development. See [.env.example](.env.example).

- **Database:** the default is embedded **PGlite** (PostgreSQL compiled to WASM) in `./data/pglite`, so nothing needs installing. Set `DATABASE_URL` to use a real PostgreSQL 15+ server. On first run the app creates its schemas, row-level security policies and the non-superuser `pca_app` role.
- **AI:** with no Anthropic credentials, a deterministic offline **mock** provider is used, which suits demos and tests. To use Claude, run `ant auth login` or set `ANTHROPIC_API_KEY`, then set `AI_PROVIDER=anthropic`. The default model is `claude-opus-5-5` and the default effort is `low`, for latency. Production AI calls need a BAA and must use an approved HIPAA-eligible configuration (§8.10, §14.5).
- **SMS:** the default `console` provider records messages at `/dev/outbox` and simulates delivery receipts. `SMS_PROVIDER=twilio` sends real texts and verifies webhook signatures at `/webhooks/sms/status` and `/webhooks/sms/inbound`. Inbound STOP, START and HELP are handled there.
- **Secrets:** in production, `TOKEN_PEPPER` and `FIELD_ENCRYPTION_KEY` are required. In development they are generated into `./data/dev-secrets.json`, which is gitignored.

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
  services/        sessions (state machine), intake, summaries, notifications, sms, jobs
  safety/          deterministic red-flag rules + engine (versioned)
  ai/              prompts, JSON schemas, validation, question engine, summary, providers, fallback bank
  lib/             crypto, audit (hash chain), redaction, phone, rate limiting, http helpers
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

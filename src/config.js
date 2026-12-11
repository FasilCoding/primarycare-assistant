// Central configuration. Secrets come from the environment (a managed secret
// store in production, §15.6); nothing secret is committed to the repository.
import fs from 'node:fs';
import crypto from 'node:crypto';

// Tests and the offline eval ignore .env so they never make real (billed) AI or SMS
// calls by accident; `npm run eval -- --live` opts back in with LOAD_DOTENV=true.
if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function'
  && (process.env.NODE_ENV !== 'test' || process.env.LOAD_DOTENV === 'true')) {
  process.loadEnvFile('.env');
}

const env = process.env;
const isProd = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';

// Development only: generated secrets persist in ./data/dev-secrets.json (gitignored)
// so encrypted fields survive restarts. Tests use per-process random values.
let devSecrets = null;
function devSecret(name, bytes) {
  if (isTest) return crypto.randomBytes(bytes).toString('base64');
  if (!devSecrets) {
    const file = './data/dev-secrets.json';
    try { devSecrets = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { devSecrets = {}; }
    devSecrets.__file = file;
  }
  if (!devSecrets[name]) {
    devSecrets[name] = crypto.randomBytes(bytes).toString('base64');
    fs.mkdirSync('./data', { recursive: true });
    const { __file, ...rest } = devSecrets;
    fs.writeFileSync(__file, JSON.stringify(rest, null, 2), { mode: 0o600 });
  }
  return devSecrets[name];
}

function secret(name, bytes = 32) {
  if (env[name]) return env[name];
  if (isProd) throw new Error(`${name} must be set in production`);
  return devSecret(name, bytes);
}

function int(name, def) {
  const v = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(v) ? v : def;
}

const aiProvider = (env.AI_PROVIDER || (env.ANTHROPIC_API_KEY ? 'anthropic' : env.OPENAI_API_KEY ? 'openai'
  : (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) ? 'gemini' : 'mock')).toLowerCase();

export const config = {
  env: env.NODE_ENV || 'development',
  isProd,
  isTest,
  port: int('PORT', 3000),
  // Public base URL used to build SMS links. No shorteners (§6.5).
  baseUrl: (env.BASE_URL || `http://localhost:${int('PORT', 3000)}`).replace(/\/$/, ''),

  // Database: DATABASE_URL -> PostgreSQL; otherwise embedded PGlite (PostgreSQL in WASM).
  databaseUrl: env.DATABASE_URL || null,
  pgliteDir: env.PGLITE_DIR || (isTest ? 'memory://' : './data/pglite'),

  // Crypto material (§6.1, §18.1).
  tokenPepper: secret('TOKEN_PEPPER'),
  // 32-byte key, base64. Used for AES-256-GCM field-level encryption of phone/DOB/AI logs.
  fieldKey: Buffer.from(secret('FIELD_ENCRYPTION_KEY', 32), 'base64'),
  bootstrapToken: env.PLATFORM_BOOTSTRAP_TOKEN || null,

  // AI provider (§8.10): "anthropic", "openai", "gemini" (each needs its API key) or
  // "mock" (deterministic/offline). Without AI_PROVIDER the first key found picks it.
  ai: {
    provider: aiProvider,
    // Claude has a default; for OpenAI and Gemini set AI_MODEL to a model your account offers.
    model: env.AI_MODEL || (aiProvider === 'anthropic' ? 'claude-opus-5-5' : aiProvider === 'mock' ? 'mock/deterministic-v1' : null),
    openai: { apiKey: env.OPENAI_API_KEY || null, baseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1' },
    gemini: { apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || null,
      baseUrl: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta' },
    effort: env.AI_EFFORT || 'low',
    timeoutMs: int('AI_TIMEOUT_MS', 20000),
    // Pause before retrying a failed summary call (busy providers recover in seconds). 0 in tests.
    summaryRetryDelayMs: int('AI_SUMMARY_RETRY_DELAY_MS', env.NODE_ENV === 'test' ? 0 : 4000),
    promptVersion: '2026-12-11.3',
    summaryPromptVersion: '2026-12-11.5-summary',
  },

  // SMS provider (§6.5). "console" logs to the dev outbox; "twilio" uses the REST API.
  sms: {
    provider: env.SMS_PROVIDER || 'console',
    twilioAccountSid: env.TWILIO_ACCOUNT_SID || null,
    twilioAuthToken: env.TWILIO_AUTH_TOKEN || null,
    twilioFrom: env.TWILIO_FROM || null,
    templateVersion: 'sms-invite-v1',
    consentVersion: 'sms-consent-v1',
    supportText: env.SMS_HELP_TEXT || 'Intake support: please ask the front desk of your medical office. Reply STOP to opt out.',
    costPerSegmentCents: Number(env.SMS_COST_PER_SEGMENT_CENTS || 0.79),
  },

  session: {
    staffIdleMinutes: 15,
    staffAbsoluteHours: 12,
    maxQuestions: 10,
    minFollowUps: 2,
    maxResends: 3,
    resendMinSeconds: 60,
    verifyMaxAttempts: 5,
    verifyWindowMinutes: 15,
  },

  alerts: {
    firstEscalationSeconds: int('ALERT_ESCALATION_SECONDS', 120),
    repeatEscalationSeconds: int('ALERT_REPEAT_SECONDS', 300),
  },

  jobs: {
    enabled: env.JOBS_ENABLED !== 'false' && !isTest,
    sweepSeconds: int('JOB_SWEEP_SECONDS', 15),
  },

  // De-identification before AI calls. Deterministic rules always run; a self-hosted
  // NER model (e.g. Microsoft Presidio) is optional. See src/lib/deid.js and src/lib/ner.js.
  deid: {
    nerUrl: env.DEID_NER_URL || null,
    nerRequired: env.DEID_NER_REQUIRED !== 'false',
    nerTimeoutMs: int('DEID_NER_TIMEOUT_MS', 5000),
    nerScoreThreshold: Number(env.DEID_NER_SCORE_THRESHOLD || 0.6),
  },

  // Billing (trial -> monthly subscription billed per active patient). "stripe" needs
  // STRIPE_SECRET_KEY; "dev" is an offline simulator (development/test only).
  billing: {
    provider: env.BILLING_PROVIDER || (env.STRIPE_SECRET_KEY ? 'stripe' : (isProd ? 'none' : 'dev')),
    stripeSecretKey: env.STRIPE_SECRET_KEY || null,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || null,
    currency: 'usd',
    defaultTrialDays: int('BILLING_TRIAL_DAYS', 30),
  },

  consentVersions: {
    ai_disclosure: 'ai-disclosure-v1',
    emergency_disclaimer: 'emergency-disclaimer-v1',
    npp_reference: 'npp-reference-v1',
  },
};

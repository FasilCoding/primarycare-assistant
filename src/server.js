// Application entry point. One unified web application with role-based
// interfaces (§3.3).
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { initDb, closeDb } from './db/index.js';
import { errorHandler, log, HttpError } from './lib/http.js';
import patientRouter from './routes/patient.js';
import { authRouter, staffRouter } from './routes/staff.js';
import clinicalRouter from './routes/clinical.js';
import adminRouter from './routes/admin.js';
import platformRouter, { ensureBootstrapToken } from './routes/platform.js';
import webhookRouter from './routes/webhooks.js';
import { startJobs, stopJobs } from './services/jobs.js';
import { devOutbox } from './services/sms.js';
import { escalationOutbox } from './services/notifications.js';
import { billingWebhookRouter, devCheckoutRouter } from './routes/billing.js';
import { getProvider } from './ai/provider.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, '..', 'public');

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: https:", "connect-src 'self'",
  "font-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');

function securityHeaders(req, res, next) {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  if (config.isProd) res.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
}

/** Require JSON bodies on state-changing API calls (blocks form-based CSRF). */
function requireJson(req, _res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
    return next(new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json'));
  }
  next();
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.isProd ? 1 : false);
  app.use(securityHeaders);
  app.use(cookieParser());

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.use('/webhooks/billing', billingWebhookRouter);
  app.use('/webhooks', webhookRouter);
  app.use('/api', express.json({ limit: '64kb' }), requireJson);
  app.use('/api/patient', patientRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/staff', staffRouter);
  app.use('/api/clinical', clinicalRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/platform', platformRouter);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'Not found')));

  // Patient pages: neutral HTML, no preview metadata, token never logged (§6.1, §6.2).
  const patientPage = (_req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(pub, 'patient', 'index.html'));
  app.get('/i/:token', patientPage);
  app.get('/intake', patientPage);

  if (!config.isProd) {
    app.use('/dev/billing-checkout', devCheckoutRouter);
    app.get('/dev/outbox', (_req, res) => res.json({ note: 'Development only — synthetic data. Disabled in production.', sms: devOutbox, escalations: escalationOutbox }));
  }

  app.use('/assets', express.static(path.join(pub, 'assets'), { maxAge: 0 }));
  app.use('/css', express.static(path.join(pub, 'css'), { maxAge: 0 }));
  app.use('/patient', express.static(path.join(pub, 'patient'), { index: false }));
  app.use('/staff', express.static(path.join(pub, 'staff')));
  app.use('/platform', express.static(path.join(pub, 'platform')));
  app.get('/', (_req, res) => res.redirect('/staff/'));

  app.use(errorHandler);
  return app;
}

export async function start() {
  getProvider(); // fail fast on a missing AI key/model or an unknown AI_PROVIDER
  await initDb();
  const app = createApp();
  const server = app.listen(config.port, async () => {
    log.info('server_started', { port: config.port, ai: config.ai.provider, model: config.ai.model, sms: config.sms.provider,
      db: config.databaseUrl ? 'postgresql' : 'pglite' });
    const token = await ensureBootstrapToken();
    if (token) {
      console.log(`\n  No platform administrator exists yet.\n  Open ${config.baseUrl}/platform/ and use bootstrap token: ${token}\n`);
    }
    console.log(`  Staff app:    ${config.baseUrl}/staff/\n  Platform:     ${config.baseUrl}/platform/\n`);
  });
  startJobs();
  const shutdown = async () => {
    stopJobs();
    server.close();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((e) => { console.error(e); process.exit(1); });
}

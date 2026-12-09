// HTTP helpers: typed errors and PHI-safe logging.

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (code, msg, extra) => new HttpError(400, code, msg, extra);
export const unauthorized = (msg = 'Authentication required') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (msg = 'Not permitted') => new HttpError(403, 'forbidden', msg);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);
export const conflict = (code, msg, extra) => new HttpError(409, code, msg, extra);
export const tooMany = (msg = 'Too many requests') => new HttpError(429, 'rate_limited', msg);

// Structured logs. Never pass tokens, names, phones or free-text answers here (§15.7).
export const log = {
  info: (event, fields = {}) => emit('info', event, fields),
  warn: (event, fields = {}) => emit('warn', event, fields),
  error: (event, fields = {}) => emit('error', event, fields),
};

function emit(level, event, fields) {
  if (process.env.NODE_ENV === 'test' && level !== 'error') return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  (level === 'error' ? console.error : console.log)(line);
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'invalid_json', message: 'Invalid JSON body' });
  }
  log.error('unhandled_error', { path: req.route?.path || 'unknown', name: err?.name, message: err?.message?.slice(0, 200) });
  res.status(500).json({ error: 'server_error', message: 'Something went wrong. Please try again.' });
}

export function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function str(v, { min = 0, max = 10000, field = 'value', trim = true } = {}) {
  if (typeof v !== 'string') throw badRequest('validation_error', `${field} is required`);
  const s = trim ? v.trim() : v;
  if (s.length < min || s.length > max) throw badRequest('validation_error', `${field} must be ${min}-${max} characters`);
  return s;
}

export function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

export function uuidParam(v, field = 'id') {
  if (!isUuid(v)) throw notFound();
  return v;
}

// Staff and platform-admin authentication (§18.1): password + mandatory TOTP
// MFA, lockout, server-side sessions with 15-minute idle and 12-hour absolute
// limits, CSRF tokens, and RBAC helpers. Tenant context always comes from the
// authenticated session, never from client input (§15.2).
import { sys } from '../db/index.js';
import { config } from '../config.js';
import { randomToken, hmac, verifyPassword, verifyTotp, decrypt, safeEqual } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { unauthorized, forbidden, HttpError } from '../lib/http.js';

export const STAFF_COOKIE = 'pca_staff';
export const PLATFORM_COOKIE = 'pca_platform';
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export function cookieOpts(maxAgeMs) {
  return { httpOnly: true, secure: config.isProd, sameSite: 'lax', path: '/', maxAge: maxAgeMs };
}

/** Shared login logic for staff_users and platform_admins. */
async function passwordLogin(kind, email, password, meta) {
  const table = kind === 'staff' ? 'core.staff_users' : 'core.platform_admins';
  const sessTable = kind === 'staff' ? 'core.staff_sessions' : 'core.platform_sessions';
  const fk = kind === 'staff' ? 'user_id' : 'admin_id';
  const actorType = kind === 'staff' ? 'staff' : 'platform_admin';
  const normalized = String(email || '').trim().toLowerCase();

  return sys(async (q) => {
    const u = await q.one(`select * from ${table} where email = $1`, [normalized]);
    const fail = async (reason) => {
      if (u) {
        await q(`update ${table} set failed_logins = failed_logins + 1,
                   locked_until = case when failed_logins + 1 >= $2 then now() + ($3 || ' minutes')::interval else locked_until end
                 where id = $1`, [u.id, MAX_FAILED, String(LOCK_MINUTES)]);
      }
      await audit(q, { actorType, actorId: u?.id || null, action: 'auth.login_failed', ip: meta.ip, userAgent: meta.userAgent,
        metadata: { reason } });
      return { ok: false };
    };
    if (!u || !u.active) return fail('unknown_or_inactive');
    if (u.locked_until && new Date(u.locked_until) > new Date()) {
      await audit(q, { actorType, actorId: u.id, action: 'auth.login_locked', ip: meta.ip, userAgent: meta.userAgent });
      return { ok: false, locked: true };
    }
    if (!u.password_hash || !verifyPassword(String(password || ''), u.password_hash)) return fail('bad_password');
    await q(`update ${table} set failed_logins = 0, locked_until = null where id = $1`, [u.id]);
    const secret = randomToken(32);
    const csrf = randomToken(24);
    const expires = new Date(Date.now() + config.session.staffAbsoluteHours * 3600_000);
    await q(`insert into ${sessTable} (${fk}, secret_hash, csrf_token, expires_at${kind === 'staff' ? ', ip, user_agent' : ''})
             values ($1,$2,$3,$4${kind === 'staff' ? ',$5,$6' : ''})`,
    kind === 'staff' ? [u.id, hmac(secret, 'staff-session'), csrf, expires, meta.ip, (meta.userAgent || '').slice(0, 300)]
      : [u.id, hmac(secret, 'platform-session'), csrf, expires]);
    await audit(q, { actorType, actorId: u.id, action: 'auth.password_ok', ip: meta.ip, userAgent: meta.userAgent });
    return { ok: true, secret, csrf, mfaEnrolled: u.mfa_enabled, expires };
  });
}

export const staffLogin = (email, password, meta) => passwordLogin('staff', email, password, meta);
export const platformLogin = (email, password, meta) => passwordLogin('platform', email, password, meta);

async function loadSession(kind, secret, { touch = true } = {}) {
  if (typeof secret !== 'string' || secret.length < 30) return null;
  const sessTable = kind === 'staff' ? 'core.staff_sessions' : 'core.platform_sessions';
  const purpose = kind === 'staff' ? 'staff-session' : 'platform-session';
  return sys(async (q) => {
    const s = await q.one(`select * from ${sessTable} where secret_hash = $1`, [hmac(secret, purpose)]);
    if (!s || s.revoked_at || new Date(s.expires_at) < new Date()) return null;
    if (Date.now() - new Date(s.last_seen_at).getTime() > config.session.staffIdleMinutes * 60000) {
      await q(`update ${sessTable} set revoked_at = now() where id = $1`, [s.id]);
      return null;
    }
    // Background refreshes (SSE-triggered refetches) do not extend the idle timeout.
    if (touch) await q(`update ${sessTable} set last_seen_at = now() where id = $1`, [s.id]);
    return s;
  });
}

/** Verify TOTP; enrolls MFA on first successful code. */
async function completeMfa(kind, session, code, meta) {
  const table = kind === 'staff' ? 'core.staff_users' : 'core.platform_admins';
  const sessTable = kind === 'staff' ? 'core.staff_sessions' : 'core.platform_sessions';
  const uid = kind === 'staff' ? session.user_id : session.admin_id;
  const actorType = kind === 'staff' ? 'staff' : 'platform_admin';
  return sys(async (q) => {
    const u = await q.one(`select id, mfa_secret_enc, mfa_enabled, locked_until from ${table} where id = $1`, [uid]);
    if (!u?.mfa_secret_enc) return { ok: false, reason: 'not_enrolled' };
    if (u.locked_until && new Date(u.locked_until) > new Date()) {
      await audit(q, { actorType, actorId: uid, action: 'auth.login_locked', ip: meta.ip, userAgent: meta.userAgent, metadata: { step: 'mfa' } });
      return { ok: false, locked: true };
    }
    const ok = verifyTotp(decrypt(u.mfa_secret_enc), code);
    await audit(q, { actorType, actorId: uid, action: ok ? 'auth.mfa_ok' : 'auth.mfa_failed', ip: meta.ip, userAgent: meta.userAgent });
    if (!ok) {
      await q(`update ${table} set failed_logins = failed_logins + 1,
                 locked_until = case when failed_logins + 1 >= $2 then now() + interval '15 minutes' else locked_until end where id = $1`,
      [uid, MAX_FAILED]);
      const after = await q.one(`select failed_logins, locked_until from ${table} where id = $1`, [uid]);
      const locked = !!after.locked_until && new Date(after.locked_until) > new Date();
      return { ok: false, locked, remaining: locked ? 0 : Math.max(0, MAX_FAILED - after.failed_logins) };
    }
    if (!u.mfa_enabled) {
      await q(`update ${table} set mfa_enabled = true where id = $1`, [uid]);
      await audit(q, { actorType, actorId: uid, action: 'auth.mfa_enrolled', ip: meta.ip, userAgent: meta.userAgent });
    }
    await q(`update ${table} set failed_logins = 0 where id = $1`, [uid]);
    await q(`update ${sessTable} set mfa_passed = true where id = $1`, [session.id]);
    return { ok: true };
  });
}

export async function staffMfa(secret, code, meta) {
  const s = await loadSession('staff', secret);
  if (!s) throw unauthorized();
  return completeMfa('staff', s, code, meta);
}

export async function platformMfa(secret, code, meta) {
  const s = await loadSession('platform', secret);
  if (!s) throw unauthorized();
  return completeMfa('platform', s, code, meta);
}

/** Pre-MFA session lookup (for enrollment screens). */
export const preMfaStaffSession = (secret) => loadSession('staff', secret);
export const preMfaPlatformSession = (secret) => loadSession('platform', secret);

function checkCsrf(req, session) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const header = req.get('x-csrf-token') || '';
  if (!safeEqual(header, session.csrf_token)) throw new HttpError(403, 'csrf', 'Invalid or missing CSRF token. Reload the page.');
}

/**
 * Staff middleware. Requires MFA. Populates req.staff.
 * With { practiceOptional: true } it allows sessions without an active practice.
 */
export function requireStaff({ practiceOptional = false } = {}) {
  return async (req, _res, next) => {
    try {
      const s = await loadSession('staff', req.cookies?.[STAFF_COOKIE], { touch: req.get('x-background') !== '1' });
      if (!s) throw unauthorized();
      if (!s.mfa_passed) throw new HttpError(401, 'mfa_required', 'Multi-factor authentication required.');
      checkCsrf(req, s);
      const data = await sys(async (q) => {
        const u = await q.one(`select id, name, email, active from core.staff_users where id = $1`, [s.user_id]);
        if (!u?.active) return null;
        const memberships = await q(`select m.practice_id, m.role, p.name as practice_name, p.status
                                     from core.staff_practice_memberships m join core.practices p on p.id = m.practice_id
                                     where m.user_id = $1 and m.active`, [u.id]);
        return { u, memberships };
      });
      if (!data) throw unauthorized();
      const active = data.memberships.filter((m) => m.practice_id === s.active_practice_id && m.status === 'active');
      if (!active.length && !practiceOptional) throw new HttpError(409, 'practice_required', 'Select a practice to continue.');
      req.staff = {
        userId: data.u.id, name: data.u.name, email: data.u.email, sessionId: s.id, csrf: s.csrf_token,
        practiceId: active.length ? s.active_practice_id : null,
        roles: active.map((m) => m.role),
        memberships: data.memberships,
        ip: req.ip, userAgent: req.get('user-agent'),
      };
      next();
    } catch (e) { next(e); }
  };
}

export const CLINICAL_ROLES = ['nurse', 'physician'];

/** Any-of role check. Logs authorization failures (§14.8). */
export function requireRole(...roles) {
  return async (req, _res, next) => {
    if (req.staff?.roles.some((r) => roles.includes(r))) return next();
    try {
      await sys((q) => audit(q, { practiceId: req.staff?.practiceId, actorType: 'staff', actorId: req.staff?.userId,
        action: 'authz.denied', ip: req.ip, userAgent: req.get('user-agent'),
        metadata: { required: roles, path: req.baseUrl + (req.route?.path || '') } }));
    } catch { /* ignore */ }
    next(forbidden());
  };
}

export const isClinical = (staff) => staff.roles.some((r) => CLINICAL_ROLES.includes(r));

export function requirePlatform() {
  return async (req, _res, next) => {
    try {
      const s = await loadSession('platform', req.cookies?.[PLATFORM_COOKIE]);
      if (!s) throw unauthorized();
      if (!s.mfa_passed) throw new HttpError(401, 'mfa_required', 'Multi-factor authentication required.');
      checkCsrf(req, s);
      const a = await sys((q) => q.one(`select id, name, email, active from core.platform_admins where id = $1`, [s.admin_id]));
      if (!a?.active) throw unauthorized();
      req.platformAdmin = { id: a.id, name: a.name, email: a.email, sessionId: s.id, csrf: s.csrf_token };
      next();
    } catch (e) { next(e); }
  };
}

export async function revokeSession(kind, secret) {
  const sessTable = kind === 'staff' ? 'core.staff_sessions' : 'core.platform_sessions';
  const purpose = kind === 'staff' ? 'staff-session' : 'platform-session';
  if (!secret) return;
  await sys((q) => q(`update ${sessTable} set revoked_at = now() where secret_hash = $1`, [hmac(secret, purpose)]));
}

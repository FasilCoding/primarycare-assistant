// Development-only demo data (synthetic, no PHI — §14.4, §15.6).
// Creates a platform admin, a demo practice and one user per role with known
// passwords and TOTP secrets. Refuses to run in production; production
// onboarding goes through the platform admin UI (§17.5).
import { config } from '../src/config.js';
import { initDb, sys, closeDb } from '../src/db/index.js';
import { hashPassword, encrypt, totp } from '../src/lib/crypto.js';

if (config.isProd) {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}

const PASSWORD = 'DemoPassword123';
const USERS = [
  ['Fran Front Desk', 'frontdesk@demo.test', ['front_desk'], 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXA'],
  ['Nina Nurse', 'nurse@demo.test', ['nurse'], 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXB'],
  ['Dr. Pat Physician', 'physician@demo.test', ['physician'], 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXC'],
  ['Alex Admin', 'admin@demo.test', ['practice_admin'], 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXD'],
];
const PLATFORM = ['Platform Owner', 'platform@demo.test', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXE'];

await initDb();
await sys(async (q) => {
  let p = await q.one(`select id from core.practices where name = 'Demo Family Medicine'`);
  if (!p) {
    p = await q.one(`insert into core.practices (name) values ('Demo Family Medicine') returning id`);
    await q(`insert into core.practice_settings (practice_id, display_name, escalation_contacts) values ($1, 'Demo Family Medicine', 'oncall@demo.test')`, [p.id]);
  }
  for (const [name, email, roles, secret] of USERS) {
    let u = await q.one(`select id from core.staff_users where email = $1`, [email]);
    if (!u) {
      u = await q.one(`insert into core.staff_users (name, email, password_hash, mfa_secret_enc, mfa_enabled) values ($1,$2,$3,$4,true) returning id`,
        [name, email, hashPassword(PASSWORD), encrypt(secret)]);
    } else {
      await q(`update core.staff_users set password_hash = $2, mfa_secret_enc = $3, mfa_enabled = true, failed_logins = 0, locked_until = null where id = $1`,
        [u.id, hashPassword(PASSWORD), encrypt(secret)]);
    }
    for (const role of roles) {
      await q(`insert into core.staff_practice_memberships (user_id, practice_id, role) values ($1,$2,$3) on conflict do nothing`, [u.id, p.id, role]);
    }
  }
  const [pn, pe, ps] = PLATFORM;
  const a = await q.one(`select id from core.platform_admins where email = $1`, [pe]);
  if (!a) await q(`insert into core.platform_admins (name, email, password_hash, mfa_secret_enc, mfa_enabled) values ($1,$2,$3,$4,true)`, [pn, pe, hashPassword(PASSWORD), encrypt(ps)]);
  else await q(`update core.platform_admins set password_hash = $2, mfa_secret_enc = $3, mfa_enabled = true where id = $1`, [a.id, hashPassword(PASSWORD), encrypt(ps)]);
});
await closeDb();

console.log('\nDemo data ready (synthetic, development only).');
console.log(`Password for every account: ${PASSWORD}`);
console.log('Get a current MFA code with:  npm run totp -- <email>\n');
for (const [, email, roles, secret] of USERS) console.log(`  ${email.padEnd(24)} ${roles.join(',').padEnd(16)} code now: ${totp(secret)}`);
console.log(`  ${PLATFORM[1].padEnd(24)} ${'platform admin'.padEnd(16)} code now: ${totp(PLATFORM[2])}`);
console.log('\nStaff app: /staff/   Platform: /platform/\n');

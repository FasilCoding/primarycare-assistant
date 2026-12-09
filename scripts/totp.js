// Development helper: print the current TOTP code for a demo account (or a raw base32 secret).
import { totp } from '../src/lib/crypto.js';

const DEMO = {
  'frontdesk@demo.test': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXA',
  'nurse@demo.test': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXB',
  'physician@demo.test': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXC',
  'admin@demo.test': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXD',
  'platform@demo.test': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXE',
};
const arg = process.argv[2];
if (!arg) {
  for (const [e, s] of Object.entries(DEMO)) console.log(`${e.padEnd(24)} ${totp(s)}`);
} else {
  const secret = DEMO[arg] || arg;
  console.log(totp(secret));
}

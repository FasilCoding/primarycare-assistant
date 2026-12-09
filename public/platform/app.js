// Platform administration UI (§15.8). Separate login; no PHI by default.
(() => {
  'use strict';
  const { h, makeApi, toast, fmt, svgNode, dialog, confirmDialog } = window.UI;
  const root = document.getElementById('root');
  let csrf = null;
  let me = null;
  const api = makeApi('/api/platform', () => csrf, () => { me = null; login('Session ended. Sign in again.'); });

  async function start() {
    const st = await api('/bootstrap-status');
    if (st.needsBootstrap) return bootstrap();
    try { const r = await api('/me'); me = r.admin; csrf = r.csrf; return main(); }
    catch (e) { if (e.data?.error === 'mfa_required') return mfa(true); return login(); }
  }

  function form(title, fields, submitLabel, onSubmit, extra) {
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const f = h('form', { class: 'login card stack', onsubmit: async (e) => {
      e.preventDefault();
      try { await onSubmit(); } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    } }, h('h1', {}, title), extra || null, ...fields.map(([label, el, hint]) => h('div', { class: 'field' }, h('label', { for: el.id }, label), el,
      hint ? h('p', { class: 'hint' }, hint) : null)), err, h('button', { type: 'submit' }, submitLabel));
    root.replaceChildren(f);
    fields[0]?.[1].focus();
  }

  function bootstrap() {
    const token = h('input', { type: 'text', id: 'bt' });
    const name = h('input', { type: 'text', id: 'bn' });
    const email = h('input', { type: 'email', id: 'be' });
    const pw = h('input', { type: 'password', id: 'bp', autocomplete: 'new-password' });
    form('Create the first platform administrator', [['Bootstrap token (printed in the server log)', token], ['Name', name], ['Email', email],
      ['Password', pw, 'At least 12 characters with letters and numbers.']], 'Create', async () => {
      await api('/bootstrap', { method: 'POST', body: { token: token.value.trim(), name: name.value, email: email.value, password: pw.value } });
      login('Administrator created. Sign in to set up two-factor authentication.');
    });
  }

  function login(message) {
    const email = h('input', { type: 'email', id: 'le', autocomplete: 'username' });
    const pw = h('input', { type: 'password', id: 'lp', autocomplete: 'current-password' });
    form('Platform administration', [['Email', email], ['Password', pw]], 'Sign in', async () => {
      const r = await api('/login', { method: 'POST', body: { email: email.value, password: pw.value } });
      mfa(r.mfaEnrolled);
    }, message ? h('div', { class: 'notice info' }, message) : null);
  }

  async function mfa(enrolled) {
    const code = h('input', { type: 'text', id: 'mc', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6' });
    let extra = null;
    if (!enrolled) {
      const s = await api('/mfa/setup');
      if (!s.enrolled) extra = h('div', {}, h('p', {}, 'Scan with an authenticator app, then enter the code.'), h('div', { class: 'qr' }, svgNode(s.qrSvg)),
        h('p', { class: 'mono small' }, `Key: ${s.secret}`));
    }
    form('Verification code', [['6-digit code', code]], 'Verify', async () => {
      await api('/mfa', { method: 'POST', body: { code: code.value.trim() } });
      const r = await api('/me'); me = r.admin; csrf = r.csrf; main();
    }, extra);
  }

  async function main() {
    const [practices, usage, health, grants] = await Promise.all([api('/practices'), api('/usage'), api('/health'), api('/break-glass')]);
    const pName = h('input', { type: 'text', id: 'np-name' });
    const pTz = h('input', { type: 'text', id: 'np-tz', value: 'America/New_York' });
    const pAdmin = h('input', { type: 'email', id: 'np-admin' });
    const created = h('div');
    const bgPractice = h('select', { 'aria-label': 'Practice' }, practices.map((p) => h('option', { value: p.id }, p.name)));
    const bgReason = h('textarea', { 'aria-label': 'Reason', maxlength: '1000' });
    const bgDur = h('input', { type: 'number', min: '5', max: '240', value: '30', 'aria-label': 'Duration minutes' });
    const bgOut = h('div');

    root.replaceChildren(
      h('div', { class: 'topbar' }, h('span', { class: 'title' }, 'Platform administration'), h('span', { class: 'spacer' }),
        h('span', {}, me.name), h('button', { type: 'button', class: 'link', onclick: async () => { await api('/logout', { method: 'POST', body: {} }); login(); } }, 'Sign out')),
      h('main', { class: 'staff stack' },
        h('div', { class: 'notice info' }, 'This console shows no patient information. Clinical access requires an approved, time-limited break-glass grant and is audited.'),
        h('section', { class: 'card' }, h('h2', {}, 'Practices'),
          h('table', {}, h('thead', {}, h('tr', {}, ['Practice', 'Status', 'Staff', 'Sessions (30d)', 'Retention (days)', 'Legal hold', ''].map((t) => h('th', {}, t)))),
            h('tbody', {}, practices.map((p) => {
              const status = h('select', { 'aria-label': 'Status' }, ['active', 'suspended', 'deactivated'].map((s) => h('option', { value: s, selected: p.status === s }, s)));
              const ret = h('input', { type: 'number', min: '30', max: '365', value: String(p.retention_days), 'aria-label': 'Retention days' });
              const hold = h('input', { type: 'checkbox', checked: p.legal_hold, 'aria-label': 'Legal hold' });
              return h('tr', {}, h('td', {}, p.name, h('div', { class: 'small muted mono' }, p.id)), h('td', {}, status), h('td', {}, String(p.staff_count)),
                h('td', {}, String(p.sessions_30d)), h('td', {}, ret), h('td', {}, hold),
                h('td', {}, h('div', { class: 'row' },
                  h('button', { type: 'button', class: 'small', onclick: async () => {
                    try { await api(`/practices/${p.id}`, { method: 'PUT', body: { status: status.value, retentionDays: ret.value, legalHold: hold.checked } }); toast('Saved.'); }
                    catch (e) { toast(e.message, 6000); }
                  } }, 'Save'),
                  h('button', { type: 'button', class: 'small secondary', onclick: () => inviteAdmin(p) }, 'Invite admin'))));
            }))),
          h('h3', {}, 'Onboard a practice'),
          h('form', { class: 'row', onsubmit: async (e) => {
            e.preventDefault();
            try {
              const r = await api('/practices', { method: 'POST', body: { name: pName.value, timezone: pTz.value, adminEmail: pAdmin.value } });
              created.replaceChildren(h('div', { class: 'notice ok' }, h('strong', {}, 'Practice created. Send this admin invitation link securely (valid 7 days):'), h('p', { class: 'mono small' }, r.adminInviteUrl)));
              setTimeout(main, 100);
            } catch (ex) { toast(ex.message, 6000); }
          } }, h('label', { for: 'np-name' }, 'Name'), pName, h('label', { for: 'np-tz' }, 'Timezone'), pTz, h('label', { for: 'np-admin' }, 'Admin email'), pAdmin,
          h('button', { type: 'submit' }, 'Create practice')), created),
        h('div', { class: 'grid2' },
          h('section', { class: 'card' }, h('h2', {}, 'Health'),
            h('div', { class: 'kv' }, h('span', {}, 'Database'), h('strong', {}, health.database), h('span', {}, 'AI provider'), h('strong', {}, `${health.aiProvider} (${health.aiModel})`),
              h('span', {}, 'SMS provider'), h('strong', {}, health.smsProvider), h('span', {}, 'Audit chain'), h('strong', {}, health.auditChain.ok ? `Intact (${health.auditChain.count} records)` : `BROKEN at #${health.auditChain.brokenAt}`),
              h('span', {}, 'Alerts unacknowledged > 2 min'), h('strong', {}, String(health.unacknowledgedAlertsOver2m))),
            h('h3', {}, 'Jobs'), h('ul', {}, health.jobs.map((j) => h('li', {}, `${j.name}: ${j.last_status} at ${fmt(j.last_run_at)}${j.last_error ? ` — ${j.last_error}` : ''}`))),
            h('h3', {}, 'Incidents (24h)'), health.incidents24h.length ? h('ul', {}, health.incidents24h.map((i) => h('li', {}, `${i.kind}: ${i.n}`))) : h('p', { class: 'muted' }, 'None'),
            health.deadLetters.length ? h('div', {}, h('h3', {}, 'Dead letters'), h('ul', {}, health.deadLetters.map((d) => h('li', { class: 'small' }, `${d.job}: ${d.error}`)))) : null),
          h('section', { class: 'card' }, h('h2', {}, 'Usage'),
            h('table', {}, h('thead', {}, h('tr', {}, ['Practice', 'Sessions 30d', 'Completed', 'Emergencies'].map((t) => h('th', {}, t)))),
              h('tbody', {}, usage.perPractice.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, String(p.sessions_30d)), h('td', {}, String(p.completed_30d)), h('td', {}, String(p.emergencies_30d)))))),
            h('p', { class: 'small' }, `SMS (30d): ${usage.sms.messages} sent, ${usage.sms.failed} failed, $${(usage.sms.cost_cents / 100).toFixed(2)}`),
            h('p', { class: 'small' }, `AI (7d): ${usage.ai.calls} calls, ${usage.ai.invalid} invalid, avg ${usage.ai.avg_latency_ms ?? '—'} ms, p95 ${usage.ai.p95_latency_ms ?? '—'} ms`))),
        h('section', { class: 'card stack' }, h('h2', {}, 'Break-glass access'),
          h('p', { class: 'small muted' }, 'Requires a reason, approval by a different platform administrator, and a time limit. Every read is audited.'),
          h('form', { class: 'stack', onsubmit: async (e) => {
            e.preventDefault();
            try { await api('/break-glass', { method: 'POST', body: { practiceId: bgPractice.value, reason: bgReason.value, durationMinutes: bgDur.value } }); toast('Request submitted for approval.'); main(); }
            catch (ex) { toast(ex.message, 6000); }
          } }, h('div', { class: 'row' }, bgPractice, h('label', {}, 'Minutes ', bgDur)), h('label', {}, 'Reason (support ticket, scope)', bgReason), h('button', { type: 'submit' }, 'Request access')),
          grants.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Practice', 'Requested by', 'Reason', 'Status', 'Expires', ''].map((t) => h('th', {}, t)))),
            h('tbody', {}, grants.map((g) => h('tr', {}, h('td', {}, g.practice_name), h('td', {}, g.requested_by_name), h('td', { class: 'small' }, g.reason),
              h('td', {}, g.status, g.approved_by_name ? ` (${g.approved_by_name})` : ''), h('td', {}, fmt(g.expires_at)),
              h('td', {}, h('div', { class: 'row' },
                g.status === 'pending' && g.requested_by !== me.id ? [
                  h('button', { type: 'button', class: 'small', onclick: async () => { try { await api(`/break-glass/${g.id}/approve`, { method: 'POST', body: {} }); main(); } catch (e) { toast(e.message); } } }, 'Approve'),
                  h('button', { type: 'button', class: 'small secondary', onclick: async () => { await api(`/break-glass/${g.id}/deny`, { method: 'POST', body: {} }); main(); } }, 'Deny')] : null,
                g.status === 'approved' && g.requested_by === me.id ? h('button', { type: 'button', class: 'small danger', onclick: () => breakGlassView(g, bgOut) }, 'View (audited)') : null,
                g.status === 'approved' ? h('button', { type: 'button', class: 'small secondary', onclick: async () => { await api(`/break-glass/${g.id}/revoke`, { method: 'POST', body: {} }); main(); } }, 'Revoke') : null)))))) : null,
          bgOut),
        h('section', { class: 'card' }, h('h2', {}, 'Platform administrators'), addAdminForm())));
  }

  function addAdminForm() {
    const name = h('input', { type: 'text', 'aria-label': 'Name', placeholder: 'Name' });
    const email = h('input', { type: 'email', 'aria-label': 'Email', placeholder: 'Email' });
    const pw = h('input', { type: 'password', 'aria-label': 'Temporary password', placeholder: 'Temporary password', autocomplete: 'new-password' });
    return h('form', { class: 'row', onsubmit: async (e) => {
      e.preventDefault();
      try { await api('/admins', { method: 'POST', body: { name: name.value, email: email.value, password: pw.value } }); toast('Administrator added. They must set up MFA at first sign-in.'); name.value = email.value = pw.value = ''; }
      catch (ex) { toast(ex.message, 6000); }
    } }, name, email, pw, h('button', { type: 'submit' }, 'Add administrator'));
  }

  async function inviteAdmin(p) {
    const email = h('input', { type: 'email', 'aria-label': 'Admin email' });
    dialog(`Invite admin to ${p.name}`, email, [
      { label: 'Create invitation', onclick: async () => {
        const r = await api(`/practices/${p.id}/invite-admin`, { method: 'POST', body: { email: email.value } });
        dialog('Invitation link', h('p', { class: 'mono small' }, r.inviteUrl), [{ label: 'Done' }]);
      } }, { label: 'Cancel', class: 'secondary' }]);
  }

  async function breakGlassView(g, out) {
    if (!(await confirmDialog('Break-glass access', 'You are about to view patient information. This access is logged and reviewed.', 'View', true))) return;
    try {
      const r = await api(`/break-glass/${g.id}/sessions`);
      out.replaceChildren(h('div', { class: 'notice danger' }, `Break-glass view — expires ${fmt(r.grant.expiresAt)}`),
        h('table', {}, h('thead', {}, h('tr', {}, ['Patient', 'Status', 'Questions', 'Created', 'Chief complaint'].map((t) => h('th', {}, t)))),
          h('tbody', {}, r.sessions.map((s) => h('tr', {}, h('td', {}, s.patient_name), h('td', {}, s.status), h('td', {}, String(s.questions_answered)),
            h('td', {}, fmt(s.created_at)), h('td', {}, s.summary?.chief_complaint || '—'))))));
    } catch (e) { toast(e.message, 6000); }
  }

  start().catch((e) => root.replaceChildren(h('p', { class: 'login' }, e.message)));
})();

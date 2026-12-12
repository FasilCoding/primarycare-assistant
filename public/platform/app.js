// Platform administration UI (§15.8). Separate login; no PHI by default.
(() => {
  'use strict';
  const { h, makeApi, toast, fmt, svgNode, dialog, confirmDialog, fullNameProblem } = window.UI;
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
    form('Create the first platform administrator', [['Bootstrap token (printed in the server log)', token], ['Full name (first and last)', name], ['Email', email],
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

  const money = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const day = (ts) => (ts ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
  const BILLING_LABEL = { trialing: 'Free trial', active: 'Subscribed', past_due: 'Payment needed', canceled: 'Canceled' };

  /** Active patients per practice in the current billing cycle, trials and pricing. */
  function billingSection(bill) {
    const pr = bill.pricing;
    const trialDays = h('input', { type: 'number', min: '1', max: '365', value: String(pr.trialDays), id: 'bp-trial' });
    const perPatient = h('input', { type: 'number', min: '0', step: '0.01', value: (pr.perActivePatientCents / 100).toFixed(2), id: 'bp-pp' });
    const baseFee = h('input', { type: 'number', min: '0', step: '0.01', value: (pr.baseFeeCents / 100).toFixed(2), id: 'bp-base' });
    const totals = bill.practices.reduce((t, p) => ({ active: t.active + p.activePatients, est: t.est + p.estimatedChargeCents }), { active: 0, est: 0 });
    return h('section', { class: 'card stack' },
      h('h2', {}, 'Subscriptions and active patients'),
      h('p', { class: 'small muted' }, `Active patients = distinct patients who verified and started at least one intake in the practice's current billing cycle (the trial period during a trial). Payment provider: ${bill.provider}.`),
      h('table', { class: 'responsive' }, h('thead', {}, h('tr', {}, ['Practice', 'Subscription', 'Billing cycle', 'Active patients', 'Est. charge', 'Payment method', 'Actions'].map((t) => h('th', {}, t)))),
        h('tbody', {}, bill.practices.map((p) => {
          const days = h('input', { type: 'number', min: '1', max: '180', value: '14', class: 'small', 'aria-label': `Days to extend trial for ${p.name}` });
          const canExtend = p.status === 'trialing' || (p.status === 'past_due' && !p.paymentMethodReady);
          return h('tr', {},
            h('td', { 'data-label': 'Practice' }, h('div', {}, p.name, p.practiceStatus !== 'active' ? h('div', { class: 'small muted' }, p.practiceStatus) : null)),
            h('td', { 'data-label': 'Subscription' }, h('div', {}, h('span', { class: `badge ${p.status === 'active' ? 'ok' : p.status === 'past_due' ? 'warn' : 'info'}` }, BILLING_LABEL[p.status] || p.status),
              p.status === 'trialing' ? h('div', { class: 'small' }, `${p.trialDaysRemaining} day(s) left · ends ${day(p.trialEndsAt)}${p.trialExtendedDays ? ` · extended ${p.trialExtendedDays}d` : ''}`) : null)),
            h('td', { class: 'small', 'data-label': 'Billing cycle' }, `${day(p.periodStart)} – ${day(p.periodEnd)}`),
            h('td', { 'data-label': 'Active patients' }, h('strong', {}, String(p.activePatients))),
            h('td', { 'data-label': 'Est. charge' }, p.status === 'trialing' ? '$0.00 (trial)' : money(p.estimatedChargeCents)),
            h('td', { class: 'small', 'data-label': 'Payment method' }, p.paymentMethodLabel || 'None'),
            h('td', { 'data-label': 'Actions' }, h('div', { class: 'row' },
              h('button', { type: 'button', class: 'small', onclick: () => usageDetails(p) }, 'Details'),
              canExtend ? h('div', { class: 'row' }, days, h('button', { type: 'button', class: 'small secondary', onclick: async () => {
              if (!(await confirmDialog('Extend trial', `Extend the free trial for ${p.name} by ${days.value} day(s)?`, 'Extend'))) return;
              try { await api(`/practices/${p.practiceId}/trial/extend`, { method: 'POST', body: { days: days.value } }); toast('Trial extended.'); main(); }
              catch (ex) { toast(ex.message, 6000); }
            } }, 'Extend trial')) : null)));
        }))),
      h('p', { class: 'small' }, `Total active patients this cycle: ${totals.active} · Estimated charges this cycle: ${money(totals.est)}`),
      h('h3', {}, 'Pricing'),
      h('form', { class: 'row', onsubmit: async (e) => {
        e.preventDefault();
        try {
          await api('/config/billing_trial_days', { method: 'PUT', body: { value: Number(trialDays.value) } });
          await api('/config/billing_per_active_patient_cents', { method: 'PUT', body: { value: Math.round(Number(perPatient.value) * 100) } });
          await api('/config/billing_base_fee_cents', { method: 'PUT', body: { value: Math.round(Number(baseFee.value) * 100) } });
          toast('Pricing saved. Applies to billing cycles that close from now on.'); main();
        } catch (ex) { toast(ex.message, 6000); }
      } }, h('label', { for: 'bp-trial' }, 'Trial length for new practices (days)'), trialDays,
      h('label', { for: 'bp-pp' }, 'Price per active patient ($)'), perPatient,
      h('label', { for: 'bp-base' }, 'Monthly base fee ($)'), baseFee,
      h('button', { type: 'submit' }, 'Save pricing')));
  }

  /** All-practice usage, collapsed until the admin asks for it. */
  function usageSummaryCard(usage) {
    const body = h('div', { class: 'stack hidden' },
      h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Practice', 'Sessions 30d', 'Completed', 'Emergencies'].map((t) => h('th', {}, t)))),
        h('tbody', {}, usage.perPractice.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, String(p.sessions_30d)), h('td', {}, String(p.completed_30d)), h('td', {}, String(p.emergencies_30d))))))),
      h('p', { class: 'small' }, `SMS (30d): ${usage.sms.messages} sent, ${usage.sms.failed} failed, $${(usage.sms.cost_cents / 100).toFixed(2)}`),
      h('p', { class: 'small' }, `AI (7d): ${usage.ai.calls} calls, ${usage.ai.invalid} invalid, avg ${usage.ai.avg_latency_ms ?? '—'} ms, p95 ${usage.ai.p95_latency_ms ?? '—'} ms`));
    const toggle = h('button', { type: 'button', class: 'small secondary', 'aria-expanded': 'false', onclick: () => {
      const open = body.classList.toggle('hidden') === false;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Hide details' : 'Show details';
    } }, 'Show details');
    return h('section', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', {}, 'Usage'), h('span', { class: 'spacer' }), toggle),
      h('p', { class: 'small muted' }, 'Platform-wide sessions, SMS and AI usage.'), body);
  }

  /** Detailed usage for one practice, loaded when the admin clicks Details. */
  async function usageDetails(p) {
    let u;
    try { u = await api(`/practices/${p.practiceId}/usage?days=30`); } catch (ex) { return toast(ex.message, 6000); }
    const kv = (rows) => h('div', { class: 'kv' }, ...rows.flatMap(([k, v]) => [h('span', {}, k), h('strong', {}, String(v ?? '—'))]));
    dialog(`${p.name}: usage (last ${u.days} days)`, h('div', { class: 'stack' },
      kv([
        ['Patients (distinct, started an intake)', u.patients],
        ['Active patients this billing cycle', p.activePatients],
        ['Intake sessions', u.sessions],
        ['Avg questions (completed)', u.avg_questions],
        ['Avg minutes to complete', u.avg_minutes],
        ['Texts sent / delivered / failed', `${u.sms.messages} / ${u.sms.delivered} / ${u.sms.failed}`],
        ['SMS segments / cost (est.)', `${u.sms.segments} / ${money(u.sms.cost_cents)}`],
        ['AI calls (invalid)', `${u.ai.calls} (${u.ai.invalid})`],
        ['AI tokens in / out', `${u.ai.input_tokens} / ${u.ai.output_tokens}`],
        ['AI cost (est.)', `$${u.ai.estimated_cost_usd}`],
        ['Safety alerts (false positives)', `${u.alerts.total} (${u.alerts.false_positives})`],
        ['Avg seconds to acknowledge an alert', u.alerts.avg_ack_seconds],
      ]),
      h('h3', {}, 'Sessions by status'),
      u.byStatus.length ? h('ul', {}, u.byStatus.map((b) => h('li', {}, `${b.status.replace(/_/g, ' ')}: ${b.n}`))) : h('p', { class: 'muted' }, 'No sessions.')),
    [{ label: 'Close', class: 'secondary' }]);
  }

  async function main() {
    const [practices, usage, health, grants, bill] = await Promise.all([api('/practices'), api('/usage'), api('/health'), api('/break-glass'), api('/billing')]);
    const pName = h('input', { type: 'text', id: 'np-name' });
    const pTz = h('input', { type: 'text', id: 'np-tz', value: 'America/New_York' });
    const pAdmin = h('input', { type: 'email', id: 'np-admin', placeholder: 'name@practice.com', autocomplete: 'off' });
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
          h('table', { class: 'responsive' }, h('thead', {}, h('tr', {}, ['Practice', 'Status', 'Staff', 'Sessions (30d)', 'Retention (days)', 'Legal hold', 'Actions'].map((t) => h('th', {}, t)))),
            h('tbody', {}, practices.map((p) => {
              const status = h('select', { 'aria-label': 'Status' }, ['active', 'suspended', 'deactivated'].map((s) => h('option', { value: s, selected: p.status === s }, s)));
              const ret = h('input', { type: 'number', min: '30', max: '365', value: String(p.retention_days), 'aria-label': 'Retention days' });
              const hold = h('input', { type: 'checkbox', checked: p.legal_hold, 'aria-label': 'Legal hold' });
              return h('tr', {}, h('td', { 'data-label': 'Practice' }, h('div', {}, p.name, h('div', { class: 'small muted mono' }, p.id))),
                h('td', { 'data-label': 'Status' }, status), h('td', { 'data-label': 'Staff' }, String(p.staff_count)),
                h('td', { 'data-label': 'Sessions (30d)' }, String(p.sessions_30d)), h('td', { 'data-label': 'Retention (days)' }, ret),
                h('td', { 'data-label': 'Legal hold' }, h('div', {}, hold)),
                h('td', { 'data-label': 'Actions' }, h('div', { class: 'row' },
                  h('button', { type: 'button', class: 'small', onclick: async () => {
                    try { await api(`/practices/${p.id}`, { method: 'PUT', body: { status: status.value, retentionDays: ret.value, legalHold: hold.checked } }); toast('Saved.'); }
                    catch (e) { toast(e.message, 6000); }
                  } }, 'Save'),
                  h('button', { type: 'button', class: 'small secondary', onclick: () => inviteAdmin(p) }, 'Invite admin'))));
            }))),
          h('h3', {}, 'Onboard a practice'),
          h('form', { class: 'form-grid', onsubmit: async (e) => {
            e.preventDefault();
            try {
              const r = await api('/practices', { method: 'POST', body: { name: pName.value, timezone: pTz.value, adminEmail: pAdmin.value } });
              created.replaceChildren(h('div', { class: 'notice ok' }, h('strong', {}, 'Practice created. Send this admin invitation link securely (valid 7 days):'), h('p', { class: 'invite-link mono small' }, r.adminInviteUrl)));
              setTimeout(main, 100);
            } catch (ex) { toast(ex.message, 6000); }
          } }, h('div', { class: 'field' }, h('label', { for: 'np-name' }, 'Practice name'), pName),
            h('div', { class: 'field' }, h('label', { for: 'np-tz' }, 'Timezone'), pTz, h('p', { class: 'hint' }, 'For example America/Chicago.')),
            h('div', { class: 'field span-all' }, h('label', { for: 'np-admin' }, "Enter the practice admin's email address"), pAdmin,
              h('p', { class: 'hint' }, 'They get a sign-up link that works once and expires in 7 days.')),
            h('div', { class: 'span-all' }, h('button', { type: 'submit' }, 'Create practice'))), created),
        billingSection(bill),
        h('div', { class: 'grid2' },
          h('section', { class: 'card' }, h('h2', {}, 'Health'),
            h('div', { class: 'kv' }, h('span', {}, 'Database'), h('strong', {}, health.database), h('span', {}, 'AI provider'), h('strong', {}, `${health.aiProvider} (${health.aiModel})`),
              h('span', {}, 'SMS provider'), h('strong', {}, health.smsProvider), h('span', {}, 'Audit chain'), h('strong', {}, health.auditChain.ok ? `Intact (${health.auditChain.count} records)` : `BROKEN at #${health.auditChain.brokenAt}`),
              h('span', {}, 'Alerts unacknowledged > 2 min'), h('strong', {}, String(health.unacknowledgedAlertsOver2m))),
            h('h3', {}, 'Jobs'), h('ul', {}, health.jobs.map((j) => h('li', {}, `${j.name}: ${j.last_status} at ${fmt(j.last_run_at)}${j.last_error ? ` — ${j.last_error}` : ''}`))),
            h('h3', {}, 'Incidents (24h)'), health.incidents24h.length ? h('ul', {}, health.incidents24h.map((i) => h('li', {}, `${i.kind}: ${i.n}`))) : h('p', { class: 'muted' }, 'None'),
            health.deadLetters.length ? h('div', {}, h('h3', {}, 'Dead letters'), h('ul', {}, health.deadLetters.map((d) => h('li', { class: 'small' }, `${d.job}: ${d.error}`)))) : null),
          usageSummaryCard(usage)),
        h('section', { class: 'card stack' }, h('h2', {}, 'Break-glass access'),
          h('p', { class: 'small muted' }, 'Requires a reason, approval by a different platform administrator, and a time limit. Every read is audited.'),
          h('form', { class: 'stack', onsubmit: async (e) => {
            e.preventDefault();
            try { await api('/break-glass', { method: 'POST', body: { practiceId: bgPractice.value, reason: bgReason.value, durationMinutes: bgDur.value } }); toast('Request submitted for approval.'); main(); }
            catch (ex) { toast(ex.message, 6000); }
          } }, h('div', { class: 'row' }, bgPractice, h('label', {}, 'Minutes ', bgDur)), h('label', {}, 'Reason (support ticket, scope)', bgReason), h('button', { type: 'submit' }, 'Request access')),
          grants.length ? h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Practice', 'Requested by', 'Reason', 'Status', 'Expires', ''].map((t) => h('th', {}, t)))),
            h('tbody', {}, grants.map((g) => h('tr', {}, h('td', {}, g.practice_name), h('td', {}, g.requested_by_name), h('td', { class: 'small' }, g.reason),
              h('td', {}, g.status, g.approved_by_name ? ` (${g.approved_by_name})` : ''), h('td', {}, fmt(g.expires_at)),
              h('td', {}, h('div', { class: 'row' },
                g.status === 'pending' && g.requested_by !== me.id ? [
                  h('button', { type: 'button', class: 'small', onclick: async () => { try { await api(`/break-glass/${g.id}/approve`, { method: 'POST', body: {} }); main(); } catch (e) { toast(e.message); } } }, 'Approve'),
                  h('button', { type: 'button', class: 'small secondary', onclick: async () => { await api(`/break-glass/${g.id}/deny`, { method: 'POST', body: {} }); main(); } }, 'Deny')] : null,
                g.status === 'approved' && g.requested_by === me.id ? h('button', { type: 'button', class: 'small danger', onclick: () => breakGlassView(g, bgOut) }, 'View (audited)') : null,
                g.status === 'approved' ? h('button', { type: 'button', class: 'small secondary', onclick: async () => { await api(`/break-glass/${g.id}/revoke`, { method: 'POST', body: {} }); main(); } }, 'Revoke') : null))))))) : null,
          bgOut),
        h('section', { class: 'card' }, h('h2', {}, 'Platform administrators'), addAdminForm())));
  }

  function addAdminForm() {
    const name = h('input', { type: 'text', 'aria-label': 'Full name', placeholder: 'First and last name' });
    const email = h('input', { type: 'email', 'aria-label': 'Email', placeholder: 'Email' });
    const pw = h('input', { type: 'password', 'aria-label': 'Temporary password', placeholder: 'Temporary password', autocomplete: 'new-password' });
    return h('form', { class: 'row', onsubmit: async (e) => {
      e.preventDefault();
      const nameErr = fullNameProblem(name.value, "the administrator's");
      if (nameErr) { toast(nameErr, 6000); name.setAttribute('aria-invalid', 'true'); name.focus(); return; }
      name.removeAttribute('aria-invalid');
      try { await api('/admins', { method: 'POST', body: { name: name.value, email: email.value, password: pw.value } }); toast('Administrator added. They must set up MFA at first sign-in.'); name.value = email.value = pw.value = ''; }
      catch (ex) { toast(ex.message, 6000); }
    } }, name, email, pw, h('button', { type: 'submit' }, 'Add administrator'));
  }

  async function inviteAdmin(p) {
    const email = h('input', { type: 'email', id: 'invite-email', autocomplete: 'off', placeholder: 'name@practice.com', 'aria-describedby': 'invite-email-hint invite-email-err' });
    const err = h('p', { class: 'error-text hidden', id: 'invite-email-err', role: 'alert' });
    const showErr = (m) => { err.textContent = m; err.classList.remove('hidden'); email.setAttribute('aria-invalid', 'true'); email.focus(); };
    const dlg = dialog(`Invite an admin to ${p.name}`, h('div', { class: 'field' },
      h('label', { for: 'invite-email' }, "Enter the practice admin's email address"), email,
      h('p', { class: 'hint', id: 'invite-email-hint' }, 'They get a sign-up link that works once and expires in 7 days.'), err), [
      { label: 'Create invitation', onclick: async () => {
        const v = email.value.trim();
        if (!v) { showErr('Enter an email address.'); return true; }
        if (!email.checkValidity() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { showErr('Enter a valid email address, like name@practice.com.'); return true; }
        try {
          const r = await api(`/practices/${p.id}/invite-admin`, { method: 'POST', body: { email: v } });
          inviteLinkDialog(v, r.inviteUrl);
        } catch (ex) { showErr(ex.message); return true; }
      } }, { label: 'Cancel', class: 'secondary' }]);
    dlg.classList.add('form-dialog');
    email.focus();
  }

  function inviteLinkDialog(email, url) {
    const status = h('p', { class: 'hint', role: 'status' });
    dialog('Invitation created', h('div', { class: 'stack' },
      h('p', {}, `Send this link to ${email} securely. It works once and expires in 7 days.`),
      h('p', { class: 'invite-link mono small' }, url), status), [
      { label: 'Copy link', onclick: async () => {
        try { await navigator.clipboard.writeText(url); status.textContent = 'Link copied.'; }
        catch { status.textContent = 'Copy failed. Select the link and copy it.'; }
        return true;
      } }, { label: 'Done', class: 'secondary' }]);
  }

  async function breakGlassView(g, out) {
    if (!(await confirmDialog('Break-glass access', 'You are about to view patient information. This access is logged and reviewed.', 'View', true))) return;
    try {
      const r = await api(`/break-glass/${g.id}/sessions`);
      out.replaceChildren(h('div', { class: 'notice danger' }, `Break-glass view — expires ${fmt(r.grant.expiresAt)}`),
        h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Patient', 'Status', 'Questions', 'Created', 'Chief complaint'].map((t) => h('th', {}, t)))),
          h('tbody', {}, r.sessions.map((s) => h('tr', {}, h('td', {}, s.patient_name), h('td', {}, s.status), h('td', {}, String(s.questions_answered)),
            h('td', {}, fmt(s.created_at)), h('td', {}, s.summary?.chief_complaint || '—')))))));
    } catch (e) { toast(e.message, 6000); }
  }

  start().catch((e) => root.replaceChildren(h('p', { class: 'login' }, e.message)));
})();

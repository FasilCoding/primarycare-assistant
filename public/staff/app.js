// Staff application: front desk, clinical dashboard and practice admin in one
// role-based interface (§3.3). The server enforces every permission; hiding
// UI here is convenience only (§3.2).
(() => {
  'use strict';
  const { h, makeApi, toast, fmt, time, svgNode, dialog, confirmDialog, beep, phoneMask, usPhoneProblem, patientNameProblem } = window.UI;
  const root = document.getElementById('root');
  let me = null;
  let csrf = null;
  let tab = null;
  let events = null;
  let idleTimer = null;
  let soundOn = true;
  let refreshers = {};

  const api = makeApi('/api', () => csrf, () => { if (me) { me = null; showLogin('Your session ended. Please sign in again.'); } });

  const STATUS_LABEL = {
    created: ['Created', 'neutral'], link_sent: ['Link sent', 'info'], started: ['Started', 'info'], in_progress: ['In progress', 'info'],
    completed: ['Completed', 'ok'], stopped_patient_called_in: ['Called in', 'ok'], stopped_emergency: ['EMERGENCY', 'danger'],
    stopped_by_patient: ['Ended by patient', 'warn'], expired: ['Expired', 'neutral'], cancelled: ['Cancelled', 'neutral'],
  };
  const badge = (status) => { const [l, c] = STATUS_LABEL[status] || [status, 'neutral']; return h('span', { class: `badge ${c}` }, l); };
  const ACTIVE = ['created', 'link_sent', 'started', 'in_progress'];
  const has = (...roles) => me && me.roles.some((r) => roles.includes(r));
  const clinical = () => has('nurse', 'physician');

  // ── Idle timeout (§18.1: 15 minutes) ──
  function resetIdle() {
    clearTimeout(idleTimer);
    if (!me) return;
    idleTimer = setTimeout(async () => { await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {}); me = null; showLogin('Signed out after 15 minutes of inactivity.'); }, (me.idleMinutes || 15) * 60_000);
  }
  ['click', 'keydown', 'pointermove', 'touchstart'].forEach((ev) => document.addEventListener(ev, () => { if (me) resetIdle(); }, { passive: true }));

  // ── Auth screens ──
  function showLogin(message) {
    if (events) { events.close(); events = null; }
    const email = h('input', { type: 'email', id: 'email', autocomplete: 'username', required: true });
    const pw = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true });
    const err = h('p', { class: `error-text${message ? '' : ' hidden'}`, role: 'alert' }, message || '');
    root.replaceChildren(h('form', { class: 'login card stack', onsubmit: async (e) => {
      e.preventDefault();
      try {
        const r = await api('/auth/login', { method: 'POST', body: { email: email.value, password: pw.value } });
        showMfa(r.mfaEnrolled);
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    } },
    h('h1', {}, 'Staff sign in'),
    h('div', { class: 'field' }, h('label', { for: 'email' }, 'Email'), email),
    h('div', { class: 'field' }, h('label', { for: 'pw' }, 'Password'), pw),
    err, h('button', { type: 'submit' }, 'Sign in'),
    h('p', { class: 'small muted' }, 'Authorized practice staff only. All access is logged.')));
    email.focus();
  }

  async function showMfa(enrolled) {
    const code = h('input', { type: 'text', id: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6' });
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const enroll = h('div');
    if (!enrolled) {
      try {
        const s = await api('/auth/mfa/setup');
        if (!s.enrolled) {
          enroll.append(h('div', { class: 'notice info' }, h('strong', {}, 'Set up two-factor authentication'),
            h('p', {}, 'Scan this code with an authenticator app (or enter the key), then type the 6-digit code.')),
          h('div', { class: 'qr' }, svgNode(s.qrSvg)), h('p', { class: 'mono small' }, `Key: ${s.secret}`));
        }
      } catch (ex) { return showLogin(ex.message); }
    }
    root.replaceChildren(h('form', { class: 'login card stack', onsubmit: async (e) => {
      e.preventDefault();
      try { await api('/auth/mfa', { method: 'POST', body: { code: code.value.trim() } }); await boot(); }
      catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    } }, h('h1', {}, 'Verification code'), enroll,
    h('div', { class: 'field' }, h('label', { for: 'code' }, '6-digit code'), code), err, h('button', { type: 'submit' }, 'Verify')));
    code.focus();
  }

  async function showAccept(token) {
    let inv;
    try { inv = await api(`/auth/invitations/${encodeURIComponent(token)}`); }
    catch (ex) { root.replaceChildren(h('div', { class: 'login card' }, h('h1', {}, 'Invitation'), h('p', {}, ex.message))); return; }
    const nameMsg = h('p', { class: 'error-text hidden', id: 'name-msg' });
    const name = h('input', { type: 'text', id: 'name', autocomplete: 'name', placeholder: 'First and last name', 'aria-describedby': 'name-msg' });
    const pw = h('input', { type: 'password', id: 'pw', autocomplete: 'new-password' });
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const checkAcceptName = () => {
      const m = window.UI.fullNameProblem(name.value);
      nameMsg.textContent = m || ''; nameMsg.classList.toggle('hidden', !m);
      if (m) name.setAttribute('aria-invalid', 'true'); else name.removeAttribute('aria-invalid');
      return !m;
    };
    name.addEventListener('blur', () => { if (name.value.trim()) checkAcceptName(); });
    name.addEventListener('input', () => { if (name.getAttribute('aria-invalid')) checkAcceptName(); });
    root.replaceChildren(h('form', { class: 'login card stack', onsubmit: async (e) => {
      e.preventDefault();
      if (!checkAcceptName()) { name.focus(); return; }
      try {
        await api('/auth/invitations/accept', { method: 'POST', body: { token, name: name.value, password: pw.value } });
        location.hash = '';
        showLogin('Account ready. Sign in to set up two-factor authentication.');
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    } }, h('h1', {}, `Join ${inv.practiceName}`),
    h('p', {}, `Email: ${inv.email}`), h('p', {}, `Role: ${inv.roles.map((r) => r.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())).join(', ')}`),
    h('div', { class: 'field' }, h('label', { for: 'name' }, 'Your full name'), name, nameMsg),
    h('div', { class: 'field' }, h('label', { for: 'pw' }, 'Create a password'), pw, h('p', { class: 'hint' }, 'At least 12 characters with letters and numbers.')),
    err, h('button', { type: 'submit' }, 'Create account')));
  }

  async function boot() {
    try { me = await api('/auth/me'); } catch (e) {
      if (e.status === 401 && e.data?.error === 'mfa_required') return showMfa(true);
      return showLogin();
    }
    csrf = me.csrf;
    if (!me.activePracticeId) {
      if (me.practices.length === 1) { await api('/auth/practice', { method: 'POST', body: { practiceId: me.practices[0].id } }); return boot(); }
      return showPracticePicker();
    }
    resetIdle();
    if (await handleBillingReturn()) tab = 'admin';
    tab = tab || (clinical() ? 'clinical' : has('front_desk', 'nurse', 'physician') ? 'frontdesk' : 'admin');
    connectEvents();
    renderShell();
  }

  // Returning from the payment provider's card page (?billing_session=... or ?billing_cancelled=1).
  async function handleBillingReturn() {
    const params = new URLSearchParams(location.search);
    const sessionId = params.get('billing_session');
    const cancelled = params.get('billing_cancelled');
    if (!sessionId && !cancelled) return false;
    history.replaceState(null, '', '/staff/');
    if (!has('practice_admin')) return false;
    if (cancelled) { toast('No payment method was added.'); return true; }
    try {
      const r = await api('/admin/billing/checkout/confirm', { method: 'POST', body: { sessionId } });
      toast(r.ok ? 'Payment method saved. Your subscription will start automatically.' : (r.message || 'The payment method was not added.'), 7000);
      me = await api('/auth/me');
    } catch (ex) { toast(ex.message, 7000); }
    return true;
  }

  function money(cents) { return `$${(Number(cents || 0) / 100).toFixed(2)}`; }
  function day(ts) { return ts ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—'; }

  /** Trial / payment banner shown to every staff role (payment prompts only to practice admins). */
  function billingBanner() {
    const b = me.billing;
    if (!b) return null;
    const admin = has('practice_admin');
    const goBilling = admin ? h('button', { type: 'button', class: 'small', onclick: () => { tab = 'admin'; renderShell(); } },
      b.paymentMethodReady ? 'View billing' : 'Add payment method') : null;
    if (b.status === 'trialing') {
      const n = b.trialDaysRemaining;
      const text = n === 0 ? 'Free trial ends today.' : `Free trial: ${n} day${n === 1 ? '' : 's'} remaining (ends ${day(b.trialEndsAt)}).`;
      const extra = admin && !b.paymentMethodReady ? ' Add a payment method to continue without interruption.'
        : (b.paymentMethodReady ? ' Your subscription starts automatically when the trial ends.' : '');
      return h('div', { class: `billing-banner ${n <= 7 ? 'warn' : 'info'}`, role: 'status' }, h('span', {}, text + extra), goBilling);
    }
    if (b.status === 'past_due' && admin) {
      return h('div', { class: 'billing-banner warn', role: 'status' },
        h('span', {}, b.paymentMethodReady ? 'A subscription payment failed. Update the payment method or retry the payment.'
          : 'Your trial has ended. Add a payment method to keep your subscription in good standing.'), goBilling);
    }
    return null;
  }

  function showPracticePicker() {
    root.replaceChildren(h('div', { class: 'login card stack' }, h('h1', {}, 'Choose a practice'),
      me.practices.length ? me.practices.map((p) => h('button', { type: 'button', onclick: async () => {
        await api('/auth/practice', { method: 'POST', body: { practiceId: p.id } }); boot();
      } }, p.name)) : h('p', {}, 'You are not an active member of any practice.'),
      h('button', { type: 'button', class: 'secondary', onclick: logout }, 'Sign out')));
  }

  async function logout() {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    me = null; csrf = null; showLogin();
  }

  function connectEvents() {
    if (events) events.close();
    events = new EventSource('/api/staff/events');
    const onEvent = (ev) => {
      let d = {};
      try { d = JSON.parse(ev.data); } catch { /* ignore */ }
      if (['safety_alert', 'alert_escalation'].includes(d.type) && clinical()) {
        if (soundOn) beep();
        toast(d.type === 'safety_alert' ? 'SAFETY ALERT: a patient needs immediate attention.' : 'Alert escalation: an alert is still unacknowledged.', 8000);
      }
      if (d.type === 'verification_locked') toast('A patient was locked out of verification. Reissue the link.', 6000);
      if (d.type === 'patient_needs_help') toast('A patient needs help from the front desk.', 6000);
      if (d.type === 'sms_opt_out') toast('A patient replied STOP. Use the QR fallback.', 6000);
      Object.values(refreshers).forEach((fn) => fn().catch(() => {}));
    };
    ['session_updated', 'safety_alert', 'alert_escalation', 'alert_acknowledged', 'alert_resolved', 'summary_ready', 'session_completed',
      'patient_called_in', 'session_cancelled', 'session_expired', 'patient_ended', 'verification_locked', 'patient_needs_help',
      'sms_failed', 'sms_opt_out', 'ai_concern_flag'].forEach((t) => events.addEventListener(t, onEvent));
  }

  // ── Shell ──
  function renderShell() {
    refreshers = {};
    const tabs = [];
    if (has('front_desk', 'nurse', 'physician', 'practice_admin')) tabs.push(['frontdesk', 'Front desk']);
    if (clinical()) tabs.push(['clinical', 'Clinical']);
    if (has('practice_admin')) tabs.push(['admin', 'Practice admin']);
    const practiceName = me.practices.find((p) => p.id === me.activePracticeId)?.name || '';
    const alertBar = h('div', { id: 'alert-bar' });
    const main = h('main', { class: 'staff', id: 'main' });
    root.replaceChildren(
      h('div', { class: 'topbar' }, h('span', { class: 'title' }, 'Intake'), h('span', {}, practiceName),
        me.practices.length > 1 ? h('button', { type: 'button', class: 'link', onclick: showPracticePicker }, 'Switch practice') : null,
        h('span', { class: 'spacer' }),
        clinical() ? h('label', { class: 'check small' }, h('input', { type: 'checkbox', checked: soundOn, onchange: (e) => { soundOn = e.target.checked; } }), 'Alert sound') : null,
        h('span', {}, `${me.user.name} (${me.roles.join(', ')})`),
        h('button', { type: 'button', class: 'link', onclick: logout }, 'Sign out')),
      billingBanner(),
      alertBar,
      h('nav', { class: 'tabs', role: 'tablist' }, tabs.map(([id, label]) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === id),
        onclick: () => { tab = id; renderShell(); } }, label))),
      main);
    if (clinical()) { refreshers.alerts = () => renderAlertBar(alertBar); renderAlertBar(alertBar); }
    if (tab === 'frontdesk') frontDesk(main);
    else if (tab === 'clinical') clinicalList(main);
    else if (tab === 'admin') adminView(main);
  }

  async function renderAlertBar(el) {
    const alerts = await api('/clinical/alerts', { background: true });
    const active = alerts.filter((a) => a.status === 'active');
    el.replaceChildren(...active.map((a) => h('div', { class: 'alert-banner', role: 'alert' },
      h('span', {}, `⚠ SAFETY ALERT (${a.severity.replace('_', ' ')}) — ${a.patientName} — ${a.type.replace(/_/g, ' ')} — ${time(a.createdAt)}${a.escalationCount ? ` — escalated ×${a.escalationCount}` : ''}`),
      h('button', { type: 'button', onclick: async () => { await api(`/clinical/alerts/${a.id}/acknowledge`, { method: 'POST', body: {} }); toast('Alert acknowledged.'); renderAlertBar(el); } }, 'Acknowledge'),
      h('button', { type: 'button', class: 'secondary', onclick: () => { tab = 'clinical'; renderShell(); openDetail(a.sessionId); } }, 'Open'))));
  }

  // ── Front desk ──
  async function frontDesk(main) {
    let scope = 'active';
    const settings = await api('/staff/practice-settings');
    const listEl = h('div');
    const operator = has('front_desk', 'nurse', 'physician');
    const formCard = operator ? newPatientForm(settings, () => load())
      : h('div', { class: 'card' }, h('h2', {}, 'Intakes'), h('p', { class: 'muted' }, 'View only. Registering patients requires a front desk or clinical role.'));
    const scopeSel = h('select', { 'aria-label': 'Show', onchange: (e) => { scope = e.target.value; load(); } },
      h('option', { value: 'active' }, 'Active intakes'), h('option', { value: 'completed' }, 'Completed / ended (7 days)'));
    main.replaceChildren(h('div', { class: 'grid2' }, formCard, h('div', { class: 'card' }, h('h2', {}, 'How it works'),
      h('ol', {}, h('li', {}, 'Confirm the patient\'s identity and mobile number verbally.'), h('li', {}, 'Read the number back and record SMS consent.'),
        h('li', {}, 'Send the link. If the text fails, show the QR code.'), h('li', {}, 'Staff do not see clinical answers.')))),
    h('div', { class: 'row' }, h('h2', {}, 'Intakes'), h('span', { class: 'spacer' }), scopeSel), listEl);

    async function load() {
      const rows = await api(`/staff/sessions?scope=${scope}`, { background: true });
      listEl.replaceChildren(rows.length ? h('table', { class: 'responsive wide' },
        h('thead', {}, h('tr', {}, ['Patient', 'Phone', 'Status', 'SMS', 'Questions', 'Created', 'Expires', 'Last activity', 'Actions'].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', {}, rows.map((r) => h('tr', { class: r.alertOpen ? 'alert-row' : '' },
          h('td', {}, r.patientName, h('div', { class: 'small muted mono' }, r.ref)),
          h('td', {}, r.maskedPhone),
          h('td', {}, badge(r.status), r.verifyLocked ? h('div', {}, h('span', { class: 'badge warn' }, 'Verification locked')) : null,
            r.needsHelp ? h('div', {}, h('span', { class: 'badge warn' }, 'Needs help')) : null),
          h('td', {}, r.smsStatus ? h('span', { class: `badge ${['failed', 'undelivered'].includes(r.smsStatus) ? 'danger' : r.smsStatus === 'delivered' ? 'ok' : 'neutral'}` }, r.smsStatus) : '—',
            r.smsError ? h('div', { class: 'small' }, `Error ${r.smsError}`) : null),
          h('td', {}, String(r.questionsAnswered)),
          h('td', {}, time(r.createdAt)), h('td', {}, ACTIVE.includes(r.status) ? time(r.expiresAt) : '—'),
          h('td', {}, r.endedAt ? `Ended ${time(r.endedAt)}` : time(r.lastActivityAt)),
          h('td', {}, operator ? sessionActions(r, settings, load) : '—'))))) : h('p', { class: 'muted' }, 'No intakes.'));
    }
    refreshers.frontdesk = load;
    load();
  }

  function sessionActions(r, settings, reload) {
    if (!ACTIVE.includes(r.status)) return h('span', { class: 'muted' }, '—');
    const out = h('div', { class: 'row' });
    const act = (label, fn, cls = 'secondary small') => out.appendChild(h('button', { type: 'button', class: cls, onclick: async () => {
      try { await fn(); await reload(); } catch (e) { toast(e.message, 6000); }
    } }, label));
    act('Resend', async () => {
      const sms = await api(`/staff/sessions/${r.id}/resend`, { method: 'POST', body: {} });
      toast(sms.status === 'failed' ? `Resend failed: ${sms.error_message || sms.error_code}` : 'New link sent.');
    });
    if (['created', 'link_sent'].includes(r.status)) {
      act('QR code', async () => {
        const qr = await api(`/staff/sessions/${r.id}/qr`, { method: 'POST', body: {} });
        dialog('Scan to start the intake', h('div', { class: 'stack' }, h('div', { class: 'qr' }, svgNode(qr.svg)),
          h('p', { class: 'small' }, 'Have the patient scan this with their own phone. Or read the link aloud:'),
          h('p', { class: 'mono small' }, qr.url), h('p', { class: 'small muted' }, `Expires ${fmt(qr.expiresAt)}. Any earlier link no longer works.`)),
        [{ label: 'Done' }]);
      });
    }
    if (has('nurse', 'physician') || settings.frontDeskCanCallIn) {
      act('Patient called in', async () => {
        if (!(await confirmDialog('Patient called in', 'Call patient into examination room and stop intake?'))) return;
        const res = await api(`/staff/sessions/${r.id}/called-in`, { method: 'POST', body: {} });
        toast(res.emergencyPreserved ? 'Recorded. Emergency alert remains active.' : 'Intake stopped. Partial summary is being prepared.');
      }, 'small');
    }
    act('Invalidate link', async () => {
      if (!(await confirmDialog('Invalidate link', 'The patient\'s link will stop working and the intake will be cancelled. Answers are kept.', 'Invalidate', true))) return;
      await api(`/staff/sessions/${r.id}/invalidate`, { method: 'POST', body: {} });
    }, 'danger secondary small');
    act('Cancel', async () => {
      if (!(await confirmDialog('Cancel intake', 'Cancel this intake? Answers already given are kept.', 'Cancel intake', true))) return;
      await api(`/staff/sessions/${r.id}/cancel`, { method: 'POST', body: {} });
    }, 'danger secondary small');
    return out;
  }

  function formatPhone(v) {
    const d = v.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : v;
  }

  function newPatientForm(settings, onCreated) {
    const name = h('input', { type: 'text', id: 'pname', maxlength: '100', autocomplete: 'off', 'aria-describedby': 'pname-msg',
      placeholder: 'First and last name' });
    const nameMsg = h('p', { class: 'hint error-text hidden', id: 'pname-msg', role: 'status' });
    // Show the problem once the field is left (or on submit); clear it as soon as it is fixed.
    const checkName = (final) => {
      const problem = patientNameProblem(name.value);
      const show = !!problem && (final || !nameMsg.classList.contains('hidden'));
      nameMsg.textContent = problem || '';
      nameMsg.classList.toggle('hidden', !show);
      name.setAttribute('aria-invalid', show ? 'true' : 'false');
      return !problem;
    };
    name.addEventListener('input', () => checkName(false));
    name.addEventListener('blur', () => { if (name.value.trim()) checkName(true); });
    const phone = phoneMask(h('input', { type: 'tel', id: 'pphone', autocomplete: 'off', placeholder: '(555) 123-4567' }));
    const readback = h('span', { class: 'mono' });
    const rb = h('input', { type: 'checkbox', id: 'readback' });
    const consent = h('input', { type: 'checkbox', id: 'consent' });
    const dob = h('input', { type: 'date', id: 'pdob' });
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const phoneMsg = h('p', { class: 'hint error-text hidden', id: 'pphone-msg', role: 'status' });
    const rbMsg = h('p', { class: 'hint warn-text hidden', id: 'readback-msg', role: 'status' });
    phone.setAttribute('aria-describedby', 'pphone-msg');
    const checkPhone = (final) => {
      const problem = usPhoneProblem(phone.value);
      const show = problem && (problem !== 'incomplete' || (final && phone.value.trim()));
      phoneMsg.textContent = problem === 'incomplete' ? 'Enter all 10 digits of the mobile number.' : (problem || '');
      phoneMsg.classList.toggle('hidden', !show);
      phone.setAttribute('aria-invalid', show ? 'true' : 'false');
      return !problem;
    };
    phone.addEventListener('input', () => {
      readback.textContent = formatPhone(phone.value);
      checkPhone(false);
      // A changed number must be read back again; say so instead of silently unticking.
      if (rb.checked) { rb.checked = false; rbMsg.textContent = 'The number changed. Read it back to the patient again, then tick this box.'; rbMsg.classList.remove('hidden'); }
    });
    phone.addEventListener('blur', () => checkPhone(true));
    rb.addEventListener('change', () => { if (rb.checked) rbMsg.classList.add('hidden'); });
    const submit = async (override = false) => {
      err.classList.add('hidden');
      if (!checkName(true)) { name.focus(); return; }
      if (!checkPhone(true)) { phone.focus(); return; }
      try {
        const out = await api('/staff/sessions', { method: 'POST', body: { name: name.value, phone: phone.value, smsConsent: consent.checked,
          readBackConfirmed: rb.checked, dob: settings.verificationMode === 'last4_dob' ? dob.value : undefined, overrideDuplicate: override } });
        if (out.optedOut) toast('This number opted out of texts (STOP). Use the QR code to start the intake.', 8000);
        else if (out.sms?.status === 'failed') toast(`Text failed: ${out.sms.error_message || out.sms.error_code}. Retry or use the QR code.`, 8000);
        else toast('Intake link sent.');
        name.value = ''; phone.value = ''; phone.dataset.prev = ''; readback.textContent = ''; rb.checked = false; consent.checked = false; dob.value = '';
        phoneMsg.classList.add('hidden'); rbMsg.classList.add('hidden'); phone.setAttribute('aria-invalid', 'false');
        nameMsg.classList.add('hidden'); name.setAttribute('aria-invalid', 'false');
        onCreated();
      } catch (e) {
        if (e.status === 409 && e.data?.error === 'duplicate_active_session') {
          if (await confirmDialog('Active intake exists', 'Another active intake exists for this phone number. Create a new one anyway? (This override is logged.)', 'Create anyway')) submit(true);
          return;
        }
        err.textContent = e.message; err.classList.remove('hidden');
      }
    };
    return h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); submit(false); } },
      h('h2', {}, 'New Patient Intake'),
      h('div', { class: 'field' }, h('label', { for: 'pname' }, 'Patient full name'), name, nameMsg),
      h('div', { class: 'field' }, h('label', { for: 'pphone' }, 'Mobile phone number (US)'), phone, phoneMsg),
      h('div', { class: 'field' }, h('p', { class: 'hint' }, 'Read back to patient: ', readback),
        h('label', { class: 'check', for: 'readback' }, rb, h('span', {}, 'I read the number back and the patient confirmed it.')), rbMsg),
      settings.verificationMode === 'last4_dob' ? h('div', { class: 'field' }, h('label', { for: 'pdob' }, 'Date of birth (identity verification only)'), dob) : null,
      h('div', { class: 'field' }, h('label', { class: 'check', for: 'consent' }, consent, h('span', {}, 'The patient agreed to receive the intake text message.'))),
      err, h('button', { type: 'submit' }, 'Send Intake Link'));
  }

  // ── Clinical ──
  const filters = { status: '', q: '', review: '', reviewer: '', from: '', to: '', today: '' };

  async function clinicalList(main) {
    const listEl = h('div');
    const inp = (k, attrs) => h('input', { ...attrs, value: filters[k], oninput: (e) => { filters[k] = e.target.value; debounce(load); } });
    const sel = (k, opts, label) => h('select', { 'aria-label': label, onchange: (e) => { filters[k] = e.target.value; load(); } },
      opts.map(([v, l]) => h('option', { value: v, selected: filters[k] === v }, l)));
    // "Today only" uses the practice's timezone (server side) and replaces the date range while ticked.
    const fromLabel = h('label', { class: 'small' }, 'From ', inp('from', { type: 'date' }));
    const toLabel = h('label', { class: 'small' }, 'To ', inp('to', { type: 'date' }));
    const syncDates = () => [fromLabel, toLabel].forEach((l) => {
      l.classList.toggle('muted', !!filters.today);
      l.querySelector('input').disabled = !!filters.today;
    });
    const todayCb = h('input', { type: 'checkbox', id: 'f-today', checked: !!filters.today,
      onchange: (e) => { filters.today = e.target.checked ? '1' : ''; syncDates(); load(); } });
    const todayBox = h('label', { class: 'check today-filter', for: 'f-today' }, todayCb, h('span', {}, 'Today only'));
    syncDates();
    main.replaceChildren(
      h('div', { class: 'row no-print' },
        inp('q', { type: 'search', placeholder: 'Search patient name', 'aria-label': 'Search patient name' }),
        sel('status', [['', 'All statuses'], ['active', 'Active'], ['completed', 'Completed'], ['stopped_patient_called_in', 'Called in'],
          ['stopped_emergency', 'Emergency'], ['stopped_by_patient', 'Ended by patient'], ['expired', 'Expired'], ['cancelled', 'Cancelled']], 'Status'),
        sel('review', [['', 'Any review status'], ['awaiting_review', 'Awaiting review'], ['reviewed', 'Reviewed'], ['follow_up_required', 'Follow-up required']], 'Review status'),
        inp('reviewer', { type: 'search', placeholder: 'Reviewer', 'aria-label': 'Reviewer' }),
        todayBox, fromLabel, toLabel),
      listEl);
    async function load() {
      const active = Object.entries(filters).filter(([k, v]) => v && !(filters.today && (k === 'from' || k === 'to')));
      const qs = new URLSearchParams(active).toString();
      const rows = await api(`/clinical/sessions?${qs}`, { background: true });
      listEl.replaceChildren(rows.length ? h('table', { class: 'responsive' },
        h('thead', {}, h('tr', {}, ['Patient', 'Status', 'Questions', 'Summary', 'Review', 'Created', 'Actions'].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', {}, rows.map((r) => h('tr', { class: r.alertsActive ? 'alert-row' : '' },
          h('td', {}, r.patientName, h('div', { class: 'small muted mono' }, r.ref)),
          h('td', {}, badge(r.status), r.alertsActive ? h('div', {}, h('span', { class: 'badge danger' }, `${r.alertsActive} active alert`)) : null,
            r.aiConcern ? h('div', {}, h('span', { class: 'badge warn' }, 'AI concern flag')) : null),
          h('td', {}, String(r.questionsAnswered)),
          h('td', {}, r.summaryVersion ? h('span', {}, `v${r.summaryVersion}`, r.partial ? h('span', { class: 'badge warn' }, ' Partial') : null,
            r.fallbackSummary ? h('span', { class: 'badge warn' }, ' Template') : null) : h('span', { class: 'muted' }, r.summaryStatus === 'pending' ? 'Generating…' : '—')),
          h('td', {}, r.reviewStatus ? h('span', { class: `badge ${r.reviewStatus === 'reviewed' ? 'ok' : r.reviewStatus === 'follow_up_required' ? 'warn' : 'info'}` }, r.reviewStatus.replace(/_/g, ' ')) : '—',
            r.reviewedBy ? h('div', { class: 'small' }, r.reviewedBy) : null),
          h('td', {}, fmt(r.createdAt)),
          h('td', {}, h('button', { type: 'button', class: 'small', onclick: () => openDetail(r.id) }, 'Open')))))) : h('p', { class: 'muted' }, filters.today ? 'No intakes today match these filters.' : 'No sessions match.'));
    }
    refreshers.clinical = load;
    load();
  }

  let debTimer;
  function debounce(fn) { clearTimeout(debTimer); debTimer = setTimeout(fn, 300); }

  async function openDetail(id, version) {
    const main = document.getElementById('main');
    delete refreshers.clinical;
    let d;
    try { d = await api(`/clinical/sessions/${id}`); } catch (e) { toast(e.message); return; }
    let shown = d.summary;
    if (version && version !== d.summary?.version) shown = await api(`/clinical/sessions/${id}/summary/${version}`);
    const sm = shown?.content;
    const isLatest = shown && d.summary && shown.version === d.summary.version;
    const v = (x) => (Array.isArray(x) ? (x.length ? h('ul', {}, x.map((i) => h('li', {}, i))) : h('span', { class: 'muted' }, 'None reported')) : (x == null || x === 'Not collected' ? h('span', { class: 'muted' }, 'Not collected') : x));

    const alertsEl = d.alerts.map((a) => h('div', { class: `notice ${a.status === 'resolved' ? 'ok' : 'danger'}` },
      h('strong', {}, `Safety alert: ${a.type.replace(/_/g, ' ')} (${a.severity.replace('_', ' ')}) — ${a.status.toUpperCase()}`),
      h('p', { class: 'small' }, `Triggered ${fmt(a.createdAt)} by rule ${a.ruleId} (rules ${a.ruleVersion}). Instruction shown to patient: “${a.instructionShown}”`),
      a.acknowledgedBy ? h('p', { class: 'small' }, `Acknowledged by ${a.acknowledgedBy} at ${fmt(a.acknowledgedAt)}`) : null,
      a.resolvedBy ? h('p', { class: 'small' }, `Resolved by ${a.resolvedBy} at ${fmt(a.resolvedAt)} — ${a.resolutionCategory}: ${a.resolutionNote}`) : null,
      a.status === 'active' ? h('button', { type: 'button', class: 'danger', onclick: async () => { await api(`/clinical/alerts/${a.id}/acknowledge`, { method: 'POST', body: {} }); openDetail(id); } }, 'Acknowledge') : null,
      a.status === 'acknowledged' ? h('button', { type: 'button', onclick: () => resolveDialog(a, id) }, 'Resolve') : null));

    const activeSession = ACTIVE.includes(d.status);
    const notesCurrent = d.notes.filter((n) => n.current);
    const noteInput = h('textarea', { id: 'note', maxlength: '5000', 'aria-label': 'New clinician note' });

    main.replaceChildren(
      h('div', { class: 'row no-print' },
        h('button', { type: 'button', class: 'secondary', onclick: () => { renderShell(); } }, '← Back to list'),
        h('span', { class: 'spacer' }),
        activeSession ? h('button', { type: 'button', onclick: async () => {
          if (!(await confirmDialog('Patient called in', 'Call patient into examination room and stop intake?'))) return;
          await api(`/staff/sessions/${id}/called-in`, { method: 'POST', body: {} }); toast('Intake stopped.'); openDetail(id);
        } }, 'Patient called in') : null,
        sm ? h('button', { type: 'button', class: 'secondary', onclick: () => window.print() }, 'Print') : null,
        sm ? h('button', { type: 'button', class: 'secondary', onclick: async () => {
          const res = await api(`/clinical/sessions/${id}/export?format=text`, { raw: true });
          await navigator.clipboard.writeText(await res.text()); toast('Summary copied to clipboard.');
        } }, 'Copy') : null,
        sm ? h('button', { type: 'button', class: 'secondary', onclick: () => download(id, 'json') }, 'Export JSON') : null,
        sm ? h('button', { type: 'button', class: 'secondary', onclick: () => download(id, 'csv') }, 'Export CSV') : null),
      h('div', { class: 'card stack' },
        h('div', { class: 'row' }, h('h1', {}, d.patient.name), badge(d.status), h('span', { class: 'muted mono' }, `ref ${d.ref}`), h('span', { class: 'muted' }, d.patient.maskedPhone)),
        h('p', { class: 'small muted' }, `Created ${fmt(d.createdAt)} · Questions answered ${d.questionsAnswered} of up to ${d.maximumQuestions}`,
          d.calledIn ? ` · Called in ${fmt(d.calledIn.at)} by ${d.calledIn.role}` : '', d.endedAt ? ` · Ended ${fmt(d.endedAt)}` : ''),
        ...alertsEl,
        shown?.partial ? h('div', { class: 'notice warn' }, h('strong', {}, 'Partial history — intake ended before completion.')) : null,
        shown?.fallback ? h('div', { class: 'notice warn' }, h('strong', {}, 'Template summary (AI summary unavailable). Review the original answers.')) : null,
        d.flags.redaction ? h('div', { class: 'notice info' }, 'Identifiers were removed from some answers before AI processing; check the original answers for meaning.') : null,
        d.flags.aiConcern ? h('div', { class: 'notice warn' }, 'The AI flagged a possible concern that did not match a safety rule. Review the answers.') : null,
        d.flags.needsHelp ? h('div', { class: 'notice warn' }, 'The patient was directed to the front desk because no question could be generated.') : null),
      sm ? h('div', { class: 'grid2' },
        h('section', { class: 'card stack' },
          h('div', { class: 'row' }, h('h2', {}, `Clinical summary v${shown.version}`), !isLatest ? h('span', { class: 'badge neutral' }, 'Older version') : null,
            h('span', { class: `badge ${shown.reviewStatus === 'reviewed' ? 'ok' : shown.reviewStatus === 'follow_up_required' ? 'warn' : 'info'}` }, shown.reviewStatus.replace(/_/g, ' '))),
          h('div', { class: 'ai-block' }, h('div', { class: 'ai-label' }, shown.fallback ? 'Automated template summary (no AI) — clinician review required' : 'AI-generated — clinician review required'),
            sm.narrative ? h('p', { class: 'narrative' }, sm.narrative) : null,
            h('details', { class: 'summary-details' },
              h('summary', {}, 'Show details'),
            h('dl', { class: 'summary-grid' },
              ...[['Chief complaint', sm.chief_complaint], ['Symptom description', sm.symptom_description], ['Onset', sm.onset], ['Duration', sm.duration],
                ['Severity', sm.severity], ['Location', sm.location], ['Associated symptoms', sm.associated_symptoms],
                ...(sm.modifying_factors ? [['Better or worse with', sm.modifying_factors]] : []), ['Positive findings', sm.positive_findings],
                ['Negative findings', sm.negative_findings], ['Relevant history', sm.relevant_history], ['Prior actions', sm.prior_actions],
                ['Functional impact', sm.functional_impact]].flatMap(([k, x]) => [h('dt', {}, k), h('dd', {}, v(x))])))),
          sm.uncertainties?.length ? h('div', { class: 'notice warn' }, h('strong', {}, 'Uncertainties'), v(sm.uncertainties)) : null,
          h('div', { class: `notice ${d.alerts.length ? 'danger' : 'info'}` }, h('strong', {}, 'Safety screening'), sm.safety_screening),
          h('div', { class: 'ai-block' }, h('div', { class: 'ai-label' }, shown.fallback ? 'Suggested discussion points — automated, not diagnoses' : 'Suggested discussion points — AI suggestions, not diagnoses'), v(sm.suggested_discussion_points)),
          h('p', { class: 'small muted' }, `Generated ${fmt(shown.generatedAt)} · ${shown.aiModel} · prompt ${shown.promptVersion}`,
            shown.reviewedBy ? ` · Reviewed by ${shown.reviewedBy} at ${fmt(shown.reviewedAt)}` : ''),
          isLatest && shown.reviewStatus !== 'reviewed' ? h('div', { class: 'row no-print' },
            h('button', { type: 'button', onclick: () => review(id, shown.version, 'reviewed') }, 'Mark reviewed'),
            h('button', { type: 'button', class: 'secondary', onclick: () => review(id, shown.version, 'follow_up_required') }, 'Follow-up required')) : null,
          h('div', { class: 'row no-print small' }, h('span', {}, 'Versions:'), d.summaryVersions.map((x) => h('button', { type: 'button', class: 'link',
            onclick: () => openDetail(id, x.version) }, `v${x.version} (${x.reviewStatus.replace(/_/g, ' ')})`)),
          !activeSession ? h('button', { type: 'button', class: 'secondary small', onclick: async () => {
            if (!(await confirmDialog('Regenerate summary', 'Create a new summary version from the stored answers? The new version will need review.'))) return;
            await api(`/clinical/sessions/${id}/regenerate`, { method: 'POST', body: {} }); toast('New version created.'); openDetail(id);
          } }, 'Regenerate') : null)),
        h('section', { class: 'card stack' },
          h('h2', {}, 'Clinician notes'),
          h('div', { class: 'human-block stack' }, h('div', { class: 'human-label' }, 'Clinician-authored'),
            notesCurrent.length ? notesCurrent.map((n) => h('div', {}, h('p', { class: 'small muted' }, `${n.author} · ${fmt(n.createdAt)}${n.supersedesId ? ' (edited)' : ''}`), h('p', {}, n.note),
              n.author === me.user.name ? h('button', { type: 'button', class: 'link no-print', onclick: () => editNote(id, n) }, 'Edit') : null)) : h('p', { class: 'muted' }, 'No notes yet.')),
          h('div', { class: 'no-print' }, noteInput, h('button', { type: 'button', onclick: async () => {
            if (!noteInput.value.trim()) return;
            await api(`/clinical/sessions/${id}/notes`, { method: 'POST', body: { note: noteInput.value } }); toast('Note saved.'); openDetail(id, version);
          } }, 'Add note')))) : h('div', { class: 'card' }, h('p', {}, activeSession ? 'Intake in progress — the summary appears when it ends.' : d.summaryStatus === 'pending' ? 'Summary is being generated…' : 'No summary (no answers were given).')),
      h('section', { class: 'card' },
        h('details', { open: !sm }, h('summary', {}, h('strong', {}, 'Original questions and answers')),
          d.questionHistory.length ? h('ol', {}, d.questionHistory.map((qq) => h('li', {},
            h('p', {}, h('strong', {}, qq.text), qq.multiSelect ? h('span', { class: 'small muted' }, ' (choose all that apply)') : null, ' ', h('span', { class: 'badge neutral' }, qq.source === 'ai' ? 'AI question' : qq.source === 'fallback' ? 'Fallback question' : 'Fixed question')),
            qq.answers.length ? qq.answers.map((a) => h('p', { class: a.current ? '' : 'muted small' },
              a.current ? '' : `Earlier answer (revision ${a.revision}): `, a.declined ? 'Prefer not to answer' : a.value, a.additionalText ? ` — “${a.additionalText}”` : '',
              h('span', { class: 'small muted' }, ` (${time(a.submittedAt)})`))) : h('p', { class: 'muted' }, 'Not answered')))) : h('p', { class: 'muted' }, 'No answers.'))),
      h('p', { class: 'small muted' }, 'AI-assisted intake for clinician review. Not a diagnosis and not the legal medical record. File in the practice EHR per practice policy.'));
    refreshers.detail = async () => { if (document.getElementById('main') === main && tab === 'clinical') { /* refresh on events */ const fresh = await api(`/clinical/sessions/${id}`, { background: true }); if (fresh.status !== d.status || (fresh.summary?.version || 0) !== (d.summary?.version || 0) || fresh.alerts.length !== d.alerts.length) openDetail(id, version); } };
  }

  async function review(id, version, status) {
    try { await api(`/clinical/sessions/${id}/review`, { method: 'POST', body: { status, version } }); toast('Review recorded.'); openDetail(id); }
    catch (e) { toast(e.message, 6000); }
  }

  function editNote(id, n) {
    const ta = h('textarea', { maxlength: '5000', 'aria-label': 'Edit note' });
    ta.value = n.note;
    dialog('Edit note', h('div', {}, h('p', { class: 'small muted' }, 'The original is kept in the edit history.'), ta), [
      { label: 'Save', onclick: async () => { await api(`/clinical/sessions/${id}/notes`, { method: 'POST', body: { note: ta.value, supersedesId: n.id } }); openDetail(id); } },
      { label: 'Cancel', class: 'secondary' }]);
  }

  function resolveDialog(a, sessionId) {
    const cat = h('select', { 'aria-label': 'Resolution category' }, [['', 'Choose…'], ['true_emergency', 'True emergency'], ['false_positive', 'False positive'],
      ['patient_left', 'Patient left'], ['other', 'Other']].map(([v, l]) => h('option', { value: v }, l)));
    const note = h('textarea', { 'aria-label': 'Resolution note', maxlength: '2000' });
    const err = h('p', { class: 'error-text hidden' });
    dialog('Resolve safety alert', h('div', { class: 'stack' }, h('label', {}, 'Category', cat), h('label', {}, 'Note (required)', note), err), [
      { label: 'Resolve', onclick: async () => {
        try { await api(`/clinical/alerts/${a.id}/resolve`, { method: 'POST', body: { category: cat.value, note: note.value } }); openDetail(sessionId); }
        catch (e) { err.textContent = e.message; err.classList.remove('hidden'); return true; }
      } }, { label: 'Cancel', class: 'secondary' }]);
  }

  async function download(id, format) {
    const res = await api(`/clinical/sessions/${id}/export?format=${format}`, { raw: true });
    const blob = await res.blob();
    const a = h('a', { href: URL.createObjectURL(blob), download: `intake-${id.slice(0, 8)}.${format}` });
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ── Billing (practice admin) ──
  const BILLING_STATUS_LABEL = { trialing: 'Free trial', active: 'Subscribed', past_due: 'Payment needed', canceled: 'Canceled' };
  function billingCard(b) {
    const addCard = async () => {
      try { const r = await api('/admin/billing/checkout', { method: 'POST', body: {} }); location.assign(r.url); } catch (ex) { toast(ex.message, 7000); }
    };
    const trial = b.status === 'trialing';
    const rows = [
      ['Status', h('span', {}, h('span', { class: `badge ${b.status === 'active' ? 'ok' : b.status === 'past_due' ? 'warn' : 'info'}` }, BILLING_STATUS_LABEL[b.status] || b.status))],
      trial ? ['Trial', `${b.trialDaysRemaining} day(s) remaining · ends ${day(b.trialEndsAt)}${b.trialExtendedDays ? ` (extended ${b.trialExtendedDays} days)` : ''}`] : null,
      [trial ? 'Trial period' : 'Current billing cycle', `${day(b.periodStart)} – ${day(b.periodEnd)}`],
      ['Price', `${money(b.pricing.perActivePatientCents)} per active patient${b.pricing.baseFeeCents ? ` + ${money(b.pricing.baseFeeCents)} per month` : ''}`],
      [trial ? 'Charge for the trial' : 'Estimated charge this cycle', trial ? '$0.00 (free trial)' : `${money(b.estimatedChargeCents)} on ${day(b.nextChargeAt)}`],
      ['Payment method', b.paymentMethodLabel || 'None on file'],
    ].filter(Boolean);
    return h('section', { class: 'card stack' },
      h('h2', {}, 'Subscription and billing'),
      h('div', { class: 'kv' }, ...rows.flatMap(([k, v]) => [h('span', {}, k), typeof v === 'string' ? h('strong', {}, v) : v])),
      h('p', { class: 'small muted' }, `An active patient is anyone who verified and started at least one intake during the billing cycle. ${trial
        ? 'Your subscription starts automatically when the trial ends.' : 'You are charged when each cycle ends.'}`),
      b.provider === 'dev' ? h('p', { class: 'small muted' }, 'Development payment simulator: no real charges.') : null,
      h('div', { class: 'row' }, h('button', { type: 'button', onclick: addCard }, b.paymentMethodReady ? 'Update payment method' : 'Add payment method')),
      b.invoices.length ? h('div', { class: 'stack' }, h('h3', {}, 'Invoices'),
        h('table', { class: 'responsive' }, h('thead', {}, h('tr', {}, ['Cycle', 'Active patients', 'Amount', 'Status', 'Actions'].map((t) => h('th', {}, t)))),
          h('tbody', {}, b.invoices.map((i) => h('tr', {},
            h('td', {}, `${day(i.period_start)} – ${day(i.period_end)}`), h('td', {}, String(i.active_patients)), h('td', {}, money(i.amount_cents)),
            h('td', {}, i.status.replace('_', ' ') + (i.failure_reason ? ` — ${i.failure_reason}` : '')),
            h('td', {}, i.status === 'failed' ? h('button', { type: 'button', class: 'small secondary', onclick: async () => {
              try {
                const r = await api(`/admin/billing/invoices/${i.id}/retry`, { method: 'POST', body: {} });
                toast(r.status === 'paid' ? 'Payment succeeded.' : 'The payment did not go through. Update the payment method.', 6000);
                me = await api('/auth/me'); renderShell();
              } catch (ex) { toast(ex.message, 6000); }
            } }, 'Retry payment') : null)))))) : null);
  }

  // ── Practice admin ──
  async function adminView(main) {
    const [s, staff, auditRows, bill] = await Promise.all([api('/admin/settings'), api('/admin/staff'), api('/admin/audit'), api('/admin/billing')]);
    const f = {
      name: h('input', { type: 'text', value: s.name, id: 'a-name' }),
      displayName: h('input', { type: 'text', value: s.displayName || '', id: 'a-dn' }),
      logoUrl: h('input', { type: 'text', value: s.logoUrl || '', id: 'a-logo', placeholder: 'https://…' }),
      timezone: h('input', { type: 'text', value: s.timezone, id: 'a-tz' }),
      expiry: h('input', { type: 'number', min: '15', max: '120', value: String(s.linkExpiryMinutes), id: 'a-exp' }),
      mode: h('select', { id: 'a-mode' }, h('option', { value: 'last4', selected: s.verificationMode === 'last4' }, 'Last 4 of mobile'),
        h('option', { value: 'last4_dob', selected: s.verificationMode === 'last4_dob' }, 'Last 4 of mobile + date of birth')),
      sms: h('input', { type: 'text', value: s.smsSender || '', id: 'a-sms' }),
      fd: h('input', { type: 'checkbox', checked: s.frontDeskCanCallIn, id: 'a-fd' }),
      esc: h('textarea', { id: 'a-esc' }),
    };
    f.esc.value = s.escalationContacts || '';
    const field = (label, el, hint) => h('div', { class: 'field' }, h('label', { for: el.id }, label), el, hint ? h('p', { class: 'hint' }, hint) : null);
    const inviteEmail = h('input', { type: 'email', id: 'inv-email' });
    const roleBoxes = ['front_desk', 'nurse', 'physician', 'practice_admin'].map((r) => [r, h('input', { type: 'checkbox', value: r })]);
    const inviteOut = h('div');
    const dsrPhone = phoneMask(h('input', { type: 'tel', id: 'dsr-phone', placeholder: 'Patient phone' }));
    const dsrOut = h('div');

    main.replaceChildren(
      h('div', { class: 'grid-main-side' },
        billingCard(bill),
        h('section', { class: 'card stack' }, h('h2', {}, 'Patients'),
          h('p', { class: 'big-number' }, String(bill.activePatients)),
          h('p', {}, `patient${bill.activePatients === 1 ? '' : 's'} used the intake this billing cycle (${day(bill.periodStart)} – ${day(bill.periodEnd)}).`))),
      h('form', { class: 'card', onsubmit: async (e) => {
          e.preventDefault();
          try {
            await api('/admin/settings', { method: 'PUT', body: { name: f.name.value, displayName: f.displayName.value, logoUrl: f.logoUrl.value, timezone: f.timezone.value,
              linkExpiryMinutes: f.expiry.value, verificationMode: f.mode.value, smsSender: f.sms.value, frontDeskCanCallIn: f.fd.checked, escalationContacts: f.esc.value } });
            toast('Settings saved.');
          } catch (ex) { toast(ex.message, 6000); }
        } }, h('h2', {}, 'Practice settings'),
        h('div', { class: 'form-grid' },
          field('Practice name', f.name), field('Name shown to patients', f.displayName), field('Logo URL (https)', f.logoUrl), field('Timezone', f.timezone),
          field('Link expiry (minutes)', f.expiry, '15–120 minutes. Fixed from when the link is sent.'), field('Identity verification', f.mode),
          field('SMS sender', f.sms),
          h('div', { class: 'field' }, h('label', { class: 'check', for: 'a-fd' }, f.fd, h('span', {}, 'Allow front desk to use “Patient called in”'))),
          h('div', { class: 'span-all' }, field('Escalation contacts', f.esc, 'Phone numbers or emails for unacknowledged safety alerts (one per line). Messages contain no patient information.'))),
        h('p', { class: 'small muted' }, `Data retention: ${s.retentionDays} days after an intake ends (set by the platform administrator).${s.legalHold ? ' Legal hold active.' : ''}`),
        h('button', { type: 'submit' }, 'Save settings')),
      h('section', { class: 'card' }, h('h2', {}, 'Staff'),
        h('table', { class: 'responsive' }, h('thead', {}, h('tr', {}, ['Name', 'Email', 'Roles', 'MFA', 'Status', 'Actions'].map((t) => h('th', {}, t)))),
          h('tbody', {}, staff.staff.map((u) => {
            const boxes = ['front_desk', 'nurse', 'physician', 'practice_admin'].map((r) => h('label', { class: 'check small' },
              h('input', { type: 'checkbox', value: r, checked: u.roles.includes(r) }), r.replace('_', ' ')));
            return h('tr', {}, h('td', {}, u.name), h('td', {}, u.email), h('td', {}, h('div', { class: 'row' }, boxes)),
              h('td', {}, u.mfaEnabled ? 'Yes' : 'Not yet'), h('td', {}, u.active ? 'Active' : 'Inactive'),
              h('td', {}, h('div', { class: 'row' },
                h('button', { type: 'button', class: 'small secondary', onclick: async () => {
                  const roles = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
                  try { await api(`/admin/staff/${u.id}/roles`, { method: 'PUT', body: { roles } }); toast('Roles updated.'); } catch (ex) { toast(ex.message, 6000); }
                } }, 'Save roles'),
                u.active && u.id !== me.user.id ? h('button', { type: 'button', class: 'small danger secondary', onclick: async () => {
                  if (!(await confirmDialog('Deactivate', `Deactivate ${u.name} for this practice?`, 'Deactivate', true))) return;
                  await api(`/admin/staff/${u.id}/deactivate`, { method: 'POST', body: {} }); adminView(main);
                } }, 'Deactivate') : null)));
          }))),
        h('h3', {}, 'Invite staff'),
        h('form', { class: 'row', onsubmit: async (e) => {
          e.preventDefault();
          try {
            const r = await api('/admin/invitations', { method: 'POST', body: { email: inviteEmail.value, roles: roleBoxes.filter(([, b]) => b.checked).map(([r2]) => r2) } });
            inviteOut.replaceChildren(h('div', { class: 'notice ok' }, h('strong', {}, 'Invitation created. Share this link securely (valid 7 days):'), h('p', { class: 'mono small' }, r.inviteUrl)));
          } catch (ex) { toast(ex.message, 6000); }
        } }, h('label', { for: 'inv-email', class: 'sr-only' }, 'Email'), inviteEmail, ...roleBoxes.map(([r, b]) => h('label', { class: 'check small' }, b, r.replace('_', ' '))),
        h('button', { type: 'submit' }, 'Invite')), inviteOut,
        staff.invitations.length ? h('p', { class: 'small muted' }, `Pending invitations: ${staff.invitations.map((i) => i.email).join(', ')}`) : null),
      h('section', { class: 'card' }, h('h2', {}, 'Patient data requests'),
        h('p', { class: 'small muted' }, 'Access, correction and deletion requests are handled by the practice. Verify the requester before acting; every action is logged.'),
        h('form', { class: 'row', onsubmit: async (e) => {
          e.preventDefault();
          try {
            const rows = await api(`/admin/patients?phone=${encodeURIComponent(dsrPhone.value)}`);
            dsrOut.replaceChildren(rows.length ? h('table', { class: 'responsive' },
              h('thead', {}, h('tr', {}, ['Patient', 'Phone', 'Sessions', 'Actions'].map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, rows.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, p.maskedPhone),
              h('td', {}, `${p.sessions} sessions`), h('td', {}, h('div', { class: 'row' },
                clinical() ? h('button', { type: 'button', class: 'small secondary', onclick: () => dsrAction(p, 'export') }, 'Export') : null,
                h('button', { type: 'button', class: 'small secondary', onclick: () => dsrAction(p, 'correct') }, 'Correct identity'),
                h('button', { type: 'button', class: 'small danger secondary', onclick: () => dsrAction(p, 'purge') }, 'Purge'))))))) : h('p', {}, 'No patient found.'));
          } catch (ex) { toast(ex.message, 6000); }
        } }, h('label', { for: 'dsr-phone', class: 'sr-only' }, 'Phone'), dsrPhone, h('button', { type: 'submit' }, 'Find patient')), dsrOut),
      auditSection(auditRows));
  }

  /** Change history: the latest 10 entries, with the rest (up to 100) on request. */
  function auditSection(auditRows) {
    const all = auditRows.slice(0, 100);
    const PAGE = 10;
    const table = (rows) => h('table', { class: 'responsive' }, h('thead', {}, h('tr', {}, ['When', 'Who', 'Action', 'Details'].map((t) => h('th', {}, t)))),
      h('tbody', {}, rows.map((a) => h('tr', {}, h('td', {}, fmt(a.timestamp)), h('td', {}, a.actor_name || a.actor_type),
        h('td', {}, a.action), h('td', { class: 'small mono' }, JSON.stringify(a.metadata).slice(0, 160))))));
    const holder = h('div', {}, table(all.slice(0, PAGE)));
    const more = all.length > PAGE ? h('button', { type: 'button', class: 'small secondary', 'aria-expanded': 'false', onclick: () => {
      const open = more.getAttribute('aria-expanded') !== 'true';
      holder.replaceChildren(table(open ? all : all.slice(0, PAGE)));
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'Show fewer' : `Show all ${all.length}`;
    } }, `Show all ${all.length}`) : null;
    return h('section', { class: 'card stack' }, h('h2', {}, 'Administrative change history'),
      all.length ? holder : h('p', { class: 'muted' }, 'No changes recorded yet.'), more);
  }

  function dsrAction(p, kind) {
    const note = h('textarea', { 'aria-label': 'Verification note', maxlength: '500' });
    const name = h('input', { type: 'text', value: p.name, 'aria-label': 'Corrected name' });
    const phone = phoneMask(h('input', { type: 'tel', 'aria-label': 'Corrected phone', placeholder: 'New phone (optional)' }));
    const err = h('p', { class: 'error-text hidden' });
    const titles = { export: 'Export patient data', correct: 'Correct identity data', purge: 'Purge patient data' };
    dialog(titles[kind], h('div', { class: 'stack' },
      kind === 'purge' ? h('div', { class: 'notice danger' }, 'This permanently deletes this patient\'s intake data, subject to legal hold. It cannot be undone. Export first if the practice needs a copy.') : null,
      kind === 'correct' ? h('div', { class: 'stack' }, h('label', {}, 'Name', name), h('label', {}, 'Phone', phone)) : null,
      h('label', {}, 'How was the requester verified? (required)', note), err), [
      { label: kind === 'purge' ? 'Purge permanently' : 'Submit', class: kind === 'purge' ? 'danger' : '', onclick: async () => {
        try {
          if (kind === 'export') {
            const res = await fetch(`/api/admin/patients/${p.id}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
              body: JSON.stringify({ verificationNote: note.value }), credentials: 'same-origin' });
            if (!res.ok) throw new Error((await res.json()).message);
            const a = h('a', { href: URL.createObjectURL(await res.blob()), download: `patient-export-${p.id.slice(0, 8)}.json` });
            document.body.appendChild(a); a.click(); a.remove();
          } else if (kind === 'correct') {
            await api(`/admin/patients/${p.id}/correct`, { method: 'POST', body: { verificationNote: note.value, name: name.value !== p.name ? name.value : undefined, phone: phone.value || undefined } });
            toast('Identity corrected.');
          } else {
            await api(`/admin/patients/${p.id}/purge`, { method: 'POST', body: { verificationNote: note.value } });
            toast('Patient data purged.');
          }
        } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); return true; }
      } }, { label: 'Cancel', class: 'secondary' }]);
  }

  // ── Router ──
  function route() {
    const m = location.hash.match(/^#\/accept\/([A-Za-z0-9_-]+)$/);
    if (m) return showAccept(m[1]);
    boot();
  }
  window.addEventListener('hashchange', route);
  route();
})();

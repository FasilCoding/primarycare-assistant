// Patient intake UI (§7). Mobile-first, one question at a time.
// No PHI in localStorage; answers are held in memory until the server confirms (§7.1).
// All content is rendered with textContent (never innerHTML) to escape output (§8.7).
(() => {
  'use strict';
  // Options that stand alone in "choose all that apply" (mirrors EXCLUSIVE_OPTION in src/ai/validate.js).
  const EXCLUSIVE = /^(?:none\b|no other\b|no,|nothing\b|not sure\b|i(?:'|’)?m not sure\b|unsure\b|prefer not\b)/i;
  const app = document.getElementById('app');
  const brandEl = document.getElementById('brand');
  const logoEl = document.getElementById('logo');
  let token = null;
  let verificationMode = 'last4';
  let pending = null; // { questionId, payload, key } awaiting confirmation (network retry)
  let editing = null; // question being corrected
  let pollTimer = null;
  let lastState = null;

  const m = location.pathname.match(/^\/i\/([A-Za-z0-9_-]{22,64})$/);
  if (m) token = m[1];

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  function render(...nodes) {
    clearTimeout(pollTimer);
    app.replaceChildren(...nodes);
    const focusTarget = app.querySelector('h1, [data-autofocus]');
    if (focusTarget) { focusTarget.setAttribute('tabindex', '-1'); focusTarget.focus({ preventScroll: false }); }
  }

  async function api(path, body) {
    const res = await fetch(`/api/patient${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok) { const e = new Error(data.message || 'Request failed'); e.status = res.status; e.data = data; throw e; }
    return data;
  }

  function setBrand(p) {
    if (!p) return;
    brandEl.textContent = p.name || 'Your medical office';
    if (p.logoUrl) { logoEl.src = p.logoUrl; logoEl.alt = `${p.name} logo`; logoEl.classList.remove('hidden'); }
  }

  function key() {
    return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');
  }

  // ── Screens ──
  function inactive(msg) {
    render(h('div', { class: 'card stack' },
      h('h1', {}, 'This link is no longer active'),
      h('p', {}, msg || 'Please contact the front desk.')));
  }

  function preStart() {
    const box = h('input', { type: 'checkbox', id: 'ack' });
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const btn = h('button', { type: 'button', onclick: async () => {
      if (!box.checked) { err.textContent = 'Please check the box to continue.'; err.classList.remove('hidden'); return; }
      btn.disabled = true;
      try { await api('/acknowledge', { token, acknowledged: true }); verifyScreen(); }
      catch (e) { btn.disabled = false; if (e.status === 404) inactive(); else { err.textContent = e.message; err.classList.remove('hidden'); } }
    } }, 'Start');
    render(h('div', { class: 'stack' },
      h('h1', {}, 'Before you start'),
      h('div', { class: 'notice info' }, h('p', {}, 'This questionnaire is completed with AI assistance. A member of your care team will review your answers. It is not a live conversation and is not monitored in real time.')),
      h('div', { class: 'notice danger' }, h('strong', {}, 'If this is a medical emergency, call 911 now.'), h('span', {}, 'Do not use this form for emergencies.')),
      h('div', { class: 'notice warn' }, h('p', {}, 'Please do not include your name, phone number, or other identifying information in your answers.')),
      h('p', { class: 'small muted' }, 'Your information is handled under your medical office\'s Notice of Privacy Practices. Ask the front desk for a copy.'),
      h('label', { class: 'check', for: 'ack' }, box, h('span', {}, 'I understand and agree to continue.')),
      err,
      h('div', { class: 'actions' }, btn)));
  }

  function verifyScreen(message) {
    const last4 = h('input', { type: 'text', id: 'last4', inputmode: 'numeric', autocomplete: 'off', maxlength: '4', pattern: '[0-9]*', 'aria-describedby': 'last4-hint', 'data-autofocus': true });
    const dob = h('input', { type: 'date', id: 'dob', autocomplete: 'bday' });
    const err = h('p', { class: `error-text${message ? '' : ' hidden'}`, role: 'alert' }, message || '');
    const btn = h('button', { type: 'submit' }, 'Continue');
    const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (ev) => {
      ev.preventDefault();
      const v = last4.value.trim();
      if (!/^\d{4}$/.test(v)) { err.textContent = 'Please enter 4 numbers.'; err.classList.remove('hidden'); return; }
      if (verificationMode === 'last4_dob' && !dob.value) { err.textContent = 'Please enter your date of birth.'; err.classList.remove('hidden'); return; }
      btn.disabled = true;
      try {
        await api('/verify', { token, last4: v, dob: verificationMode === 'last4_dob' ? dob.value : undefined });
        token = null;
        history.replaceState(null, '', '/intake'); // remove the token from the address bar (§6.1)
        loadState();
      } catch (e) {
        btn.disabled = false;
        if (e.status === 404) return inactive();
        if (e.status === 409) return inactive('This link was already opened on another device. Please ask the front desk to send a new link.');
        if (e.status === 423 || e.data?.locked) return render(h('div', { class: 'card stack' }, h('h1', {}, 'Please contact the front desk'), h('p', {}, 'There were too many attempts. The front desk can help you.')));
        if (e.status === 429) { err.textContent = 'Too many tries. Please wait a few minutes or ask the front desk.'; err.classList.remove('hidden'); return; }
        err.textContent = `${e.data?.message || "That didn't match our records."}${e.data?.remaining != null ? ` You have ${e.data.remaining} ${e.data.remaining === 1 ? 'try' : 'tries'} left.` : ''}`;
        err.classList.remove('hidden');
      }
    } },
    h('h1', {}, 'Confirm it\'s you'),
    h('div', { class: 'field' }, h('label', { for: 'last4' }, 'Last 4 digits of your mobile number'), last4,
      h('p', { class: 'hint', id: 'last4-hint' }, 'The number this message was sent to.')),
    verificationMode === 'last4_dob' ? h('div', { class: 'field' }, h('label', { for: 'dob' }, 'Your date of birth'), dob) : null,
    err,
    h('div', { class: 'actions' }, btn));
    render(form);
  }

  function terminal(state) {
    const views = {
      completed: ['Thank you', ['Thank you. Your responses have been submitted to your care team. Your physician will review this information with you during your visit.', 'You may close this page. Please tell the front desk that you have finished.']],
      called_in: ['You are being called in', ['Your care team has stopped this questionnaire. Please speak with the front desk.', 'Your answers so far were saved for your care team.']],
      ended: ['Questionnaire ended', ['Thank you. The answers you gave were sent to your care team.', 'You may close this page. Please tell the front desk that you have finished.']],
      expired: ['This link has expired', ['Your answers so far were saved. Please contact the front desk.']],
      cancelled: ['Questionnaire stopped', ['Your care team has stopped this questionnaire. Please speak with the front desk.']],
      reissued: ['Please use your new link', ['A new link was sent for this questionnaire. Please open the newest text message, or ask the front desk for help.']],
      help: ['Please ask the front desk for help', ['We could not load the next question. Your answers so far were saved. Please ask the front desk for help.']],
    };
    if (state.status === 'emergency') {
      const i = state.instruction || { title: 'Get help now', text: 'Please tell the front desk right away. If this is an emergency, call 911.' };
      return render(h('div', { class: 'emergency-box stack', role: 'alert' },
        h('h1', {}, i.title), h('p', {}, i.text),
        h('p', {}, h('strong', {}, 'Staff have been notified.')),
        i.severity === 'life_threatening' ? h('a', { class: 'btn danger', href: 'tel:911' }, 'Call 911') : null));
    }
    const [title, paras] = views[state.status] || views.help;
    render(h('div', { class: 'card stack' }, h('h1', {}, title), ...paras.map((p) => h('p', {}, p)),
      state.message ? h('p', { class: 'muted' }, state.message) : null));
  }

  function thinking() {
    render(h('div', { class: 'card stack', role: 'status' }, h('h1', {}, 'One moment…'), h('p', {}, 'Getting your next question.')));
    pollTimer = setTimeout(loadState, 2000);
  }

  function retryScreen() {
    render(h('div', { class: 'card stack', role: 'alert' },
      h('h1', {}, 'Connection problem'),
      h('p', {}, 'We could not reach the server. Your answer has not been lost.'),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => sendPending() }, 'Try again'))));
  }

  function confirmEnd() {
    render(h('div', { class: 'card stack' },
      h('h1', {}, 'End the questionnaire?'),
      h('p', {}, 'Your answers so far will be sent to your care team. You will not be able to add more.'),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'danger', onclick: async () => {
          try { show(await api('/end', {})); } catch (e) { handleError(e); }
        } }, 'Yes, end now'),
        h('button', { type: 'button', class: 'secondary', onclick: () => show(lastState) }, 'No, keep going'))));
  }

  function questionScreen(state, q, existing) {
    const isRevision = !!existing;
    let selected = existing && !existing.declined ? existing.value : null;
    // "Choose all that apply" questions keep a set of selections.
    const multi = !!q.multiSelect && !q.isInitial && q.type === 'multiple_choice';
    // Fixed details screen: one single-choice group per part.
    const parts = q.type === 'details' ? q.options : null;
    const chosen = parts && existing && !existing.declined && existing.values && !Array.isArray(existing.values) ? { ...existing.values } : {};
    const picked = new Set(multi && existing && !existing.declined
      ? (Array.isArray(existing.values) ? existing.values : q.options.filter((o) => String(existing.value || '').split('; ').includes(o)))
      : []);
    const progress = isRevision ? `Changing your answer to question ${q.number}` : `Question ${q.number} of up to ${state.maxQuestions}`;
    const err = h('p', { class: 'error-text hidden', role: 'alert' });
    const showErr = (t) => { err.textContent = t; err.classList.remove('hidden'); };
    let input = null;
    let other = null;
    const body = [];

    if (q.isInitial || q.type === 'free_text') {
      const max = 1000;
      const counter = h('p', { class: 'counter', 'aria-live': 'polite' });
      input = h('textarea', { id: 'answer', maxlength: String(max), 'aria-describedby': 'ans-hint', 'data-autofocus': true });
      if (existing && !existing.declined) input.value = existing.value;
      const upd = () => { counter.textContent = `${input.value.length} / ${max}`; };
      input.addEventListener('input', upd); upd();
      body.push(h('label', { for: 'answer', class: 'sr-only' }, q.text), input, counter,
        h('p', { class: 'hint', id: 'ans-hint' }, q.isInitial ? 'Describe it in your own words. Please do not include your name or phone number.' : 'Type your answer.'));
    } else if (parts) {
      parts.forEach((part, pi) => {
        const legendId = `part-${pi}-label`;
        const group = h('div', { class: 'options', role: 'radiogroup', 'aria-labelledby': legendId });
        part.options.forEach((opt, i) => {
          const id = `part-${pi}-opt-${i}`;
          const radio = h('input', { type: 'radio', name: `part-${part.key}`, id, value: opt });
          if (chosen[part.key] === opt) radio.checked = true;
          const lab = h('label', { class: `option${chosen[part.key] === opt ? ' selected' : ''}`, for: id }, radio, h('span', {}, opt));
          radio.addEventListener('change', () => {
            chosen[part.key] = opt;
            group.querySelectorAll('.option').forEach((o) => o.classList.remove('selected'));
            lab.classList.add('selected');
          });
          group.appendChild(lab);
        });
        body.push(h('fieldset', { class: 'detail-part' }, h('legend', { id: legendId }, part.label), group));
      });
    } else if (multi) {
      const hintId = 'multi-hint';
      const group = h('div', { class: 'options', role: 'group', 'aria-label': q.text, 'aria-describedby': hintId });
      const boxes = [];
      const sync = () => {
        boxes.forEach(({ box, lab, opt }) => { box.checked = picked.has(opt); lab.classList.toggle('selected', picked.has(opt)); });
        const otherOn = [...picked].some((o) => /^other$/i.test(o));
        if (other) other.wrap.classList.toggle('hidden', !(q.allowOtherText || otherOn));
        if (other) other.label.textContent = otherOn && q.otherTextRequired ? 'Please describe "Other" (required)' : 'Add details (optional)';
      };
      q.options.forEach((opt, i) => {
        const id = `opt-${i}`;
        const box = h('input', { type: 'checkbox', name: 'opt', id, value: opt });
        const lab = h('label', { class: 'option', for: id }, box, h('span', {}, opt));
        box.addEventListener('change', () => {
          if (box.checked) {
            // "None of these" / "Not sure" stand alone; choosing a symptom clears them.
            if (EXCLUSIVE.test(opt)) picked.clear();
            else [...picked].filter((o) => EXCLUSIVE.test(o)).forEach((o) => picked.delete(o));
            picked.add(opt);
          } else picked.delete(opt);
          sync();
        });
        boxes.push({ box, lab, opt });
        group.appendChild(lab);
      });
      body.push(h('p', { class: 'hint', id: hintId }, 'Choose all that apply.'), group);
      const ta = h('textarea', { id: 'details', maxlength: '500' });
      if (existing?.additionalText) ta.value = existing.additionalText;
      const label = h('label', { for: 'details' }, 'Add details (optional)');
      const wrap = h('div', { class: 'field hidden' }, label, ta, h('p', { class: 'hint' }, 'Up to 500 characters.'));
      other = { ta, wrap, label };
      body.push(wrap);
      sync();
    } else {
      const group = h('div', { class: 'options', role: 'radiogroup', 'aria-label': q.text });
      q.options.forEach((opt, i) => {
        const id = `opt-${i}`;
        const radio = h('input', { type: 'radio', name: 'opt', id, value: opt });
        if (selected === opt) radio.checked = true;
        const lab = h('label', { class: `option${selected === opt ? ' selected' : ''}`, for: id }, radio, h('span', {}, opt));
        radio.addEventListener('change', () => {
          selected = opt;
          group.querySelectorAll('.option').forEach((o) => o.classList.remove('selected'));
          lab.classList.add('selected');
          if (other) other.wrap.classList.toggle('hidden', !(q.allowOtherText || /^other$/i.test(opt)));
          if (other) other.label.textContent = /^other$/i.test(opt) && q.otherTextRequired ? 'Please describe (required)' : 'Add details (optional)';
        });
        group.appendChild(lab);
      });
      body.push(group);
      const ta = h('textarea', { id: 'details', maxlength: '500' });
      if (existing?.additionalText) ta.value = existing.additionalText;
      const label = h('label', { for: 'details' }, 'Add details (optional)');
      const wrap = h('div', { class: `field${q.allowOtherText || /^other$/i.test(selected || '') ? '' : ' hidden'}` }, label, ta, h('p', { class: 'hint' }, 'Up to 500 characters.'));
      other = { ta, wrap, label };
      body.push(wrap);
    }

    const submit = (declined) => {
      let payload;
      if (declined) payload = { declined: true };
      else if (input) {
        const v = input.value.trim();
        if (q.isInitial && v.length < 2) return showErr('Please tell us a little more (at least 2 characters).');
        if (!v) return showErr('Please type an answer, or choose "Prefer not to answer".');
        payload = { value: v };
      } else if (parts) {
        const missing = parts.find((p) => !chosen[p.key]);
        if (missing) return showErr(`Please answer "${missing.label}" (or choose "Not sure").`);
        payload = { parts: { ...chosen } };
      } else if (multi) {
        if (!picked.size) return showErr('Please choose at least one answer, or "Prefer not to answer".');
        const details = other?.ta.value.trim() || '';
        if ([...picked].some((o) => /^other$/i.test(o)) && q.otherTextRequired && !details) return showErr('Please describe your answer for "Other".');
        payload = { values: q.options.filter((o) => picked.has(o)), additionalText: details || undefined };
      } else {
        if (!selected) return showErr('Please choose an answer, or "Prefer not to answer".');
        const details = other?.ta.value.trim() || '';
        if (/^other$/i.test(selected) && q.otherTextRequired && !details) return showErr('Please describe your answer for "Other".');
        payload = { value: selected, additionalText: details || undefined };
      }
      pending = { questionId: q.id, payload: { ...payload, revise: isRevision }, key: key() };
      sendPending();
    };

    const actions = h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => submit(false) }, isRevision ? 'Save change' : 'Continue'),
      h('button', { type: 'button', class: 'secondary', onclick: () => submit(true) }, 'Prefer not to answer'));
    const nav = h('div', { class: 'row' });
    if (isRevision) nav.appendChild(h('button', { type: 'button', class: 'link', onclick: () => { editing = null; show(lastState); } }, 'Cancel change'));
    else if (state.answered?.length) nav.appendChild(h('button', { type: 'button', class: 'link', onclick: () => reviewScreen(state) }, 'Go back / change an answer'));
    nav.appendChild(h('span', { class: 'spacer' }));
    nav.appendChild(h('button', { type: 'button', class: 'link', onclick: confirmEnd }, 'End questionnaire'));

    render(h('div', {},
      warningBanner(state),
      h('p', { class: 'progress' }, progress),
      h('h1', { class: 'question' }, q.text),
      ...body, err, actions, nav));
  }

  function reviewScreen(state) {
    render(h('div', { class: 'stack' },
      h('h1', {}, 'Your answers'),
      h('p', { class: 'muted' }, 'Choose an answer to change it.'),
      h('ul', { class: 'answered-list' }, state.answered.map((a) => h('li', {},
        h('p', {}, h('strong', {}, `${a.number}. ${a.text}`)),
        h('p', {}, a.answer.declined ? 'Prefer not to answer' : a.answer.value + (a.answer.additionalText ? ` — ${a.answer.additionalText}` : '')),
        h('button', { type: 'button', class: 'secondary small', onclick: () => { editing = a; questionScreen(state, a, a.answer); } }, 'Change')))),
      h('button', { type: 'button', onclick: () => show(state) }, 'Back to current question')));
  }

  async function sendPending() {
    if (!pending) return;
    const p = pending;
    try {
      const state = await api('/answer', { questionId: p.questionId, idempotencyKey: p.key, ...p.payload });
      pending = null;
      editing = null;
      show(state);
    } catch (e) {
      if (!e.status) return retryScreen(); // network error: keep answer in memory
      if (e.status === 400) {
        pending = null;
        const msg = e.data?.message || 'Please check your answer.';
        show(lastState);
        const el = app.querySelector('.error-text');
        if (el) { el.textContent = msg; el.classList.remove('hidden'); }
        return;
      }
      pending = null;
      handleError(e);
    }
  }

  // Urgent warnings that let the questionnaire continue: shown full screen once, then as a reminder.
  const seenWarnings = new Set();
  function warningScreen(state, fresh) {
    fresh.forEach((w) => seenWarnings.add(w.id));
    render(h('div', { class: 'warning-box stack', role: 'alert' },
      ...fresh.map((w) => h('p', { class: 'warning-text' }, w.text)),
      h('button', { type: 'button', 'data-autofocus': true, onclick: () => show(state) }, 'Continue')));
  }
  function warningBanner(state) {
    if (!state.warnings?.length) return null;
    return h('p', { class: 'notice warn', role: 'note' }, state.warnings[0].text);
  }

  function show(state) {
    if (!state) return loadState();
    lastState = state;
    setBrand(state.practice);
    const fresh = (state.warnings || []).filter((w) => !seenWarnings.has(w.id));
    if (fresh.length && ['question', 'thinking', 'help'].includes(state.status)) return warningScreen(state, fresh);
    if (state.status === 'question') {
      if (editing) return questionScreen(state, editing, editing.answer);
      return questionScreen(state, state.question, null);
    }
    if (state.status === 'thinking') return thinking();
    return terminal(state);
  }

  function handleError(e) {
    if (!e.status) return retryScreen();
    if (e.status === 401) return terminal({ status: 'expired' });
    if (e.status === 429) return render(h('div', { class: 'card' }, h('h1', {}, 'Please slow down'), h('p', {}, 'Wait a moment and try again.')));
    render(h('div', { class: 'card stack' }, h('h1', {}, 'Something went wrong'), h('p', {}, 'Please try again, or ask the front desk for help.'),
      h('button', { type: 'button', onclick: loadState }, 'Try again')));
  }

  async function loadState() {
    try { show(await api('/state')); } catch (e) { handleError(e); }
  }

  async function init() {
    if (token) {
      try {
        const info = await api('/open', { token });
        setBrand(info.practice);
        verificationMode = info.verificationMode;
        if (info.state === 'resume') { token = null; history.replaceState(null, '', '/intake'); return loadState(); }
        if (info.state === 'bound_elsewhere') return inactive('This link was already opened on another device. Please ask the front desk to send a new link.');
        if (info.state === 'locked') return render(h('div', { class: 'card stack' }, h('h1', {}, 'Please contact the front desk'), h('p', {}, 'There were too many attempts. The front desk can help you.')));
        return preStart();
      } catch (e) {
        if (!e.status) return retryScreenInit();
        return inactive();
      }
    }
    if (location.pathname === '/intake') return loadState();
    inactive();
  }

  function retryScreenInit() {
    render(h('div', { class: 'card stack' }, h('h1', {}, 'Connection problem'), h('p', {}, 'Please check your connection.'),
      h('button', { type: 'button', onclick: init }, 'Try again')));
  }

  init();
})();

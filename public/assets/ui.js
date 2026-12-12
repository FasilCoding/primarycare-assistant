// Shared UI helpers for the staff and platform apps. Text is always rendered
// with textContent; the only HTML injected is server-generated QR SVG.
window.UI = (() => {
  'use strict';
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    if (tag === 'table' && el.classList.contains('responsive')) labelCells(el);
    return el;
  }

  // Responsive tables stack into cards on narrow screens; each cell shows its
  // column heading (data-label) so the card stays readable.
  function labelCells(table) {
    const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    for (const tr of table.querySelectorAll('tbody tr')) {
      [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label') && heads[i]) td.setAttribute('data-label', heads[i]); });
    }
  }

  /** Formats US phone digits progressively: "(312) 482-91", "+1 (312) 482-9100". */
  function formatUsPhone(value) {
    let d = String(value || '').replace(/\D/g, '');
    // US area codes never start with 1, so a leading 1 is the country code.
    const cc = d.startsWith('1');
    if (cc) d = d.slice(1);
    d = d.slice(0, 10);
    let out = '';
    if (d.length > 0) out = d.length < 4 ? `(${d}` : `(${d.slice(0, 3)}) `;
    if (d.length >= 4) out += d.slice(3, 6);
    if (d.length >= 7) out += `-${d.slice(6)}`;
    return cc ? (out ? `+1 ${out}` : '+1') : out;
  }

  /**
   * Why a US number would be rejected, or null if it is acceptable. Mirrors
   * normalizeUsPhone in src/lib/phone.js (the server stays the authority).
   * Returns 'incomplete' while fewer than 10 digits have been entered.
   */
  function usPhoneProblem(value) {
    let d = String(value || '').replace(/\D/g, '');
    if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
    if (d.length < 10) return 'incomplete';
    if (d.length > 10) return 'Too many digits for a US number.';
    if (/^[01]/.test(d)) return 'The area code (first 3 digits) cannot start with 0 or 1.';
    if (/^[01]/.test(d.slice(3))) return 'The 4th digit cannot be 0 or 1 (the exchange cannot start with 0 or 1).';
    if (/^\d11/.test(d)) return 'The area code cannot be a service code like 211 or 911.';
    if (d.slice(3, 6) === '555' && d.slice(6, 8) === '01') return 'Numbers 555-0100 to 555-0199 are reserved for fiction and cannot receive texts.';
    return null;
  }

  /** Formats a phone <input> as the user types or pastes, keeping the caret after the same digit. */
  function phoneMask(input) {
    input.setAttribute('inputmode', 'tel');
    input.setAttribute('maxlength', '20');
    input.addEventListener('input', (e) => {
      const raw = input.value;
      const caret = input.selectionStart ?? raw.length;
      let digitsBefore = raw.slice(0, caret).replace(/\D/g, '').length;
      let next = formatUsPhone(raw);
      // Backspace over a format character (")", " ", "-"): remove the digit before it instead.
      if (e.inputType === 'deleteContentBackward' && next === formatUsPhone(input.dataset.prev || '') && digitsBefore > 0) {
        const all = raw.replace(/\D/g, '');
        next = formatUsPhone(all.slice(0, digitsBefore - 1) + all.slice(digitsBefore));
        digitsBefore -= 1;
      }
      input.value = next;
      input.dataset.prev = next;
      let pos = 0;
      for (let seen = 0; pos < next.length && seen < digitsBefore; pos++) if (/\d/.test(next[pos])) seen++;
      if (document.activeElement === input) input.setSelectionRange(pos, pos);
    });
    return input;
  }

  function makeApi(base, getCsrf, onUnauthorized) {
    return async function api(path, { method = 'GET', body, background = false, raw = false } = {}) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (method !== 'GET' && getCsrf()) headers['X-CSRF-Token'] = getCsrf();
      if (background) headers['X-Background'] = '1';
      const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin', cache: 'no-store' });
      if (raw) { if (!res.ok) throw Object.assign(new Error('Request failed'), { status: res.status }); return res; }
      let data = {};
      try { data = await res.json(); } catch { /* empty */ }
      if (!res.ok) {
        const e = Object.assign(new Error(data.message || `Request failed (${res.status})`), { status: res.status, data });
        if (res.status === 401 && onUnauthorized && !path.includes('/login') && !path.includes('/mfa')) onUnauthorized(e);
        throw e;
      }
      return data;
    };
  }

  let toastTimer;
  function toast(msg, ms = 4000) {
    let el = document.getElementById('toast');
    if (!el) { el = h('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.appendChild(el); }
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function fmt(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    return d.toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function time(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }

  function svgNode(svgText) {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svg = doc.documentElement;
    if (svg.nodeName.toLowerCase() !== 'svg') return h('span', {}, 'QR unavailable');
    svg.querySelectorAll('script, foreignObject').forEach((n) => n.remove());
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for the intake link');
    return document.importNode(svg, true);
  }

  function dialog(title, content, actions) {
    const dlg = h('dialog', { 'aria-labelledby': 'dlg-title' }, h('h2', { id: 'dlg-title' }, title), content,
      h('div', { class: 'row dialog-actions' }, actions.map((a) => h('button', { type: 'button', class: a.class || '', onclick: async () => {
        if (a.onclick) { const keep = await a.onclick(dlg); if (keep === true) return; }
        dlg.close(); dlg.remove();
      } }, a.label))));
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    dlg.showModal();
    return dlg;
  }

  function confirmDialog(title, text, confirmLabel = 'Confirm', danger = false) {
    return new Promise((resolve) => {
      dialog(title, h('p', {}, text), [
        { label: confirmLabel, class: danger ? 'danger' : '', onclick: () => resolve(true) },
        { label: 'Cancel', class: 'secondary', onclick: () => resolve(false) },
      ]);
    });
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.35, 0.7].forEach((t) => {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.25, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.3);
        o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.3);
      });
    } catch { /* audio unavailable */ }
  }

  /** Mirrors fullNameProblem in src/lib/names.js: first and last name required. Returns a message or null. */
  function patientNameProblem(input) { return fullNameProblem(input, "the patient's"); }
  function fullNameProblem(input, whose = 'your') {
    const name = String(input == null ? '' : input).trim().replace(/\s+/g, ' ');
    const letters = (p) => (p.match(/\p{L}/gu) || []).length;
    if (!name) return `Enter ${whose} full name.`;
    if (name.length > 100) return 'The name must be 100 characters or fewer.';
    if (!/^[\p{L}\p{M}' ’.-]+$/u.test(name)) return 'Names can contain only letters, spaces, hyphens, apostrophes and periods.';
    const parts = name.split(' ').filter((p) => letters(p) > 0);
    if (parts.length < 2) return `Enter ${whose} first and last name.`;
    if (letters(parts[0]) < 2 || letters(parts[parts.length - 1]) < 2) return 'Enter the full first and last name, not initials.';
    return null;
  }

  return { h, makeApi, toast, fmt, time, svgNode, dialog, confirmDialog, beep, formatUsPhone, phoneMask, usPhoneProblem, patientNameProblem, fullNameProblem };
})();

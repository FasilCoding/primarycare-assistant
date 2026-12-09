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
    return el;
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
      h('div', { class: 'row' }, actions.map((a) => h('button', { type: 'button', class: a.class || '', onclick: async () => {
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

  return { h, makeApi, toast, fmt, time, svgNode, dialog, confirmDialog, beep };
})();

// Small DOM helpers shared by the planner and settings pages.
export const $ = id => document.getElementById(id);
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const options = (items, selected) => items.map(([v, label]) => '<option value="' + esc(v) + '"' + (String(v) === String(selected ?? '') ? ' selected' : '') + '>' + esc(label) + '</option>').join('');

/** Modal dialog; resolves with the clicked button's value (or null when closed). */
export function dialog(title, html, buttons = [['close', 'Close']]) {
  const d = $('dialog');
  d.innerHTML = '<form method="dialog"><h2>' + esc(title) + '</h2><div class="dialog-body">' + html + '</div><footer>' +
    // Last button first in the DOM (the footer shows them reversed): Enter in a field presses the form's first button, which must not be Cancel.
    [...buttons].reverse().map(([v, label, primary]) => '<button value="' + esc(v) + '"' + (primary ? ' class="primary"' : '') + '>' + esc(label) + '</button>').join('') + '</footer></form>';
  d.returnValue = ''; // or Escape would answer with the previous dialog's button
  d.showModal();
  return new Promise(resolve => d.addEventListener('close', () => resolve(d.returnValue || null), { once: true }));
}

let toastTimer;
export function toast(text, kind = 'info') {
  const t = $('toast');
  t.textContent = text; t.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), kind === 'error' ? 8000 : 3500);
}

export function download(name, text, type) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Ask for a file; resolves with its text (or bytes when `binary`), or null. */
export function pickFile(accept, binary = false) {
  return new Promise(resolve => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept });
    input.onchange = async () => resolve(input.files[0] ? (binary ? new Uint8Array(await input.files[0].arrayBuffer()) : await input.files[0].text()) : null);
    input.click();
  });
}

const pad = n => String(n).padStart(2, '0');
/** A Date's local calendar date as ISO (today is `isoOf(new Date())`: the reader's day, not UTC's). */
export const isoOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

const DATE = [{ day: 'numeric', month: 'short' }, { day: 'numeric', month: 'short', year: '2-digit' }].map(o => new Intl.DateTimeFormat(undefined, o));
/** '2026-11-24' → '24 Nov' in the reader's locale, for the screen (files keep ISO dates). The year shows when it is not this year. */
export const fmtDate = iso => {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return DATE[+(y !== new Date().getFullYear())].format(new Date(y, m - 1, d));
};

/** Marks the active tab of a tab strip and keeps it in the URL hash, so a reload or a link returns to it. */
export function markTab(nav, name) {
  for (const b of nav.querySelectorAll('[data-tab]')) { const on = b.dataset.tab === name; b.classList.toggle('active', on); if (on) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current'); }
  history.replaceState(null, '', '#' + name);
}

// <details class="menu"> closes on a click outside, on picking an item, and on Escape.
addEventListener('click', e => { for (const m of document.querySelectorAll('details.menu[open]')) if (!m.contains(e.target) || e.target.closest('.menu-pop button, .menu-pop a')) m.open = false; });
addEventListener('keydown', e => { if (e.key === 'Escape') for (const m of document.querySelectorAll('details.menu[open]')) { m.open = false; m.querySelector('summary').focus(); } });

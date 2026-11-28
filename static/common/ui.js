// Small DOM helpers shared by the planner and settings pages.
export const $ = id => document.getElementById(id);
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const options = (items, selected) => items.map(([v, label]) => '<option value="' + esc(v) + '"' + (String(v) === String(selected ?? '') ? ' selected' : '') + '>' + esc(label) + '</option>').join('');

/** Modal dialog; resolves with the clicked button's value (or null when closed). */
export function dialog(title, html, buttons = [['close', 'Close']]) {
  const d = $('dialog');
  d.innerHTML = '<form method="dialog"><h2>' + esc(title) + '</h2><div class="dialog-body">' + html + '</div><footer>' +
    buttons.map(([v, label, primary]) => '<button value="' + esc(v) + '"' + (primary ? ' class="primary"' : '') + '>' + esc(label) + '</button>').join('') + '</footer></form>';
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

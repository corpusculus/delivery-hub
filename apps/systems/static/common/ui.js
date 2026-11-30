// Small DOM helpers shared by the Delivery Hub Systems pages.
import { csvLine } from '../../src/shared/csv.js';

export const $ = id => document.getElementById(id);
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const options = (items, selected) => items.map(([v, label]) => '<option value="' + esc(v) + '"' + (String(v) === String(selected ?? '') ? ' selected' : '') + '>' + esc(label) + '</option>').join('');

export function modal(title, html) {
  $('dialogTitle').textContent = title;
  $('body').innerHTML = html;
  if (!$('modal').open) $('modal').showModal();
  $('modal').scrollTop = 0;
}
export const closeModal = () => $('modal').close();

let toastTimer;
export function toast(text) {
  $('notice').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('notice').textContent = ''; }, 4000);
}

export function downloadCsv(rows, name) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['\uFEFF' + rows.map(csvLine).join('\r\n')], { type: 'text/csv' })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** A date; timeZone 'UTC' for date-only values (stored as midnight UTC), so they are not a day early west of UTC. */
export const day = (iso, timeZone) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone }) : '—');
export const ageDays = iso => (iso ? Math.floor((Date.now() - Date.parse(iso)) / 86400000) : Infinity);
/** A file's text: UTF-8, or Windows-1252 when it is not valid UTF-8 (Excel's plain "CSV" on Windows). */
export const decodeText = buf => { try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); } };
export const readFile = file => file.arrayBuffer().then(decodeText, () => { throw new Error('The file could not be read.'); });

export const LEVEL_NAMES = { release: 'Release', sp: 'Service pack', hotfix: 'Hotfix', cu: 'Critical update' };
/** The dot after a version that runs behind a release: notice (ring), warn (amber) or alert (rust). */
export function behindMark(m) {
  if (!m) return '';
  const text = LEVEL_NAMES[m.level] + ' ' + m.version + ' out for ' + m.days + ' day' + (m.days === 1 ? '' : 's');
  return '<span class="behind ' + esc(m.mark) + '" role="img" aria-label="' + esc(text) + '" title="' + esc(text) + '"></span>';
}

/** A product cell: one version, a range when servers differ (a half-finished upgrade), or a dash; and its behind mark. */
export function versionCell(range, mark) {
  if (!range) return '<span class="none">—</span>';
  const [lo, hi] = range;
  return (lo === hi ? '<code class="v">' + esc(lo) + '</code>' : '<code class="v mixed" title="Servers run different versions">' + esc(lo) + ' – ' + esc(hi) + '</code>') + behindMark(mark);
}

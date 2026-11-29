// Small SVG charts (no library). Colors from the validated reference palette: categorical slots in fixed order,
// one teal ramp for magnitude (the family accent), reserved status colors always paired with a label. Every chart has hover titles and a table.
import { esc } from './ui.js';

export const SERIES = ['#257de0', '#f47230', '#00b894']; // categorical slots 1–3 (pass all-pairs CVD checks)
export const STATUS = { green: '#0aac23', amber: '#fbb315', serious: '#f18a59', red: '#dc3c3d' };
const RAMP = ['#dcefe6', '#b2d9c6', '#86c2a6', '#5aa886', '#3a8d6d', '#256f54', '#16503c'];
/** Teal ramp step for 0..1 (magnitude). */
export const ramp = v => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.floor(v * RAMP.length)))];
export const STATUS_ICON = { green: '●', amber: '▲', red: '■' };
export const badge = (status, text) => '<span class="badge ' + status + '"><i style="color:' + STATUS[status] + '">' + STATUS_ICON[status] + '</i> ' + esc(text ?? status) + '</span>';

const fmt = v => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : String(Math.round(v * 10) / 10));
const nice = max => { const p = 10 ** Math.floor(Math.log10(max || 1)), m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };

function table(labels, series) {
  return '<details class="chart-table"><summary>Show as table</summary><table><tr><th></th>' + series.map(s => '<th>' + esc(s.name) + '</th>').join('') + '</tr>' +
    labels.map((l, i) => '<tr><th>' + esc(l) + '</th>' + series.map(s => '<td>' + (s.values[i] == null ? '' : fmt(s.values[i])) + '</td>').join('') + '</tr>').join('') + '</table></details>';
}
// Always drawn, so charts side by side line up.
const legend = series => '<div class="legend">' + series.map((s, i) => '<span><i style="background:' + (s.color ?? SERIES[i]) + '"></i>' + esc(s.name) + '</span>').join('') + '</div>';

/**
 * Line or bar chart over shared x labels. `series` = [{ name, values, kind: 'line'|'bar', color? }] (≤ 3, one y axis).
 * Lines are direct-labeled at their last point; bars are grouped with a 2px gap.
 */
export function chart({ title, labels, series, height = 220, unit = '' }) {
  const W = 720, H = height, L = 48, R = 90, T = 12, B = 28, w = W - L - R, h = H - T - B;
  const max = nice(Math.max(1, ...series.flatMap(s => s.values.filter(v => v != null))));
  const x = i => L + (labels.length <= 1 ? w / 2 : (i + 0.5) * (w / labels.length)), y = v => T + h - (v / max) * h;
  const bars = series.filter(s => s.kind === 'bar'), bw = Math.max(2, Math.min(28, w / labels.length / Math.max(1, bars.length) - 2));
  let svg = '';
  for (let k = 0; k <= 4; k++) { const v = (max / 4) * k; svg += '<line x1="' + L + '" x2="' + (L + w) + '" y1="' + y(v) + '" y2="' + y(v) + '" class="grid"/><text x="' + (L - 6) + '" y="' + (y(v) + 4) + '" class="axis" text-anchor="end">' + fmt(v) + '</text>'; }
  const every = Math.ceil(labels.length / 12);
  labels.forEach((l, i) => { if (i % every === 0) svg += '<text x="' + x(i) + '" y="' + (H - 8) + '" class="axis" text-anchor="middle">' + esc(l) + '</text>'; });
  series.forEach((s, si) => {
    const color = s.color ?? SERIES[si];
    if (s.kind === 'bar') {
      const bi = bars.indexOf(s);
      s.values.forEach((v, i) => { if (!v) return; const bx = x(i) - (bars.length * (bw + 2)) / 2 + bi * (bw + 2); svg += '<rect x="' + bx + '" y="' + y(v) + '" width="' + bw + '" height="' + Math.max(0, y(0) - y(v)) + '" rx="2" fill="' + color + '"><title>' + esc(labels[i] + ' · ' + s.name + ': ' + fmt(v) + unit) + '</title></rect>'; });
    } else {
      const pts = s.values.map((v, i) => (v == null ? null : [x(i), y(v)])).filter(Boolean);
      if (!pts.length) return;
      svg += '<polyline fill="none" stroke="' + color + '" stroke-width="2" points="' + pts.map(p => p.join(',')).join(' ') + '"/>';
      s.values.forEach((v, i) => { if (v != null) svg += '<circle cx="' + x(i) + '" cy="' + y(v) + '" r="8" fill="transparent"><title>' + esc(labels[i] + ' · ' + s.name + ': ' + fmt(v) + unit) + '</title></circle>'; });
      const last = pts.at(-1);
      svg += '<text x="' + (last[0] + 6) + '" y="' + (last[1] + 4) + '" class="label">' + esc(s.name) + '</text>';
    }
  });
  return '<figure class="chart">' + (title ? '<figcaption>' + esc(title) + '</figcaption>' : '') + legend(series) +
    '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(title ?? 'Chart') + '">' + svg + '</svg>' + table(labels, series) + '</figure>';
}

/** Heatmap rows × columns; `cell(r, c)` → { value 0..n, text, title, over }. Over-capacity cells get the status red and a ▲ mark. */
export function heatmap({ rows, cols, cell, rowLabel = r => r, colLabel = c => c }) {
  return '<div class="heat-wrap"><table class="heat" style="min-width:' + (170 + cols.length * 40) + 'px"><tr><th></th>' + cols.map(c => '<th>' + esc(colLabel(c)) + '</th>').join('') + '</tr>' +
    rows.map(r => '<tr><th>' + esc(rowLabel(r)) + '</th>' + cols.map(c => {
      const x = cell(r, c);
      if (!x) return '<td></td>';
      const bg = x.over ? STATUS.red : ramp(Math.min(1, x.value)), dark = x.over || x.value > 0.55;
      return '<td title="' + esc(x.title) + '" style="background:' + bg + ';color:' + (dark ? '#fff' : '#1e332c') + '">' + (x.over ? '▲' : '') + esc(x.text) + '</td>';
    }).join('') + '</tr>').join('') + '</table></div>';
}

/** Inline progress bar for a 0–100 value, optionally in a status color. Put the number next to it. */
export const meter = (pct, status) => '<span class="meter" aria-hidden="true"><i style="width:' + Math.max(0, Math.min(100, pct || 0)) + '%' + (status ? ';background:' + STATUS[status] : '') + '"></i></span>';

/** Health banner: the status and the rules behind it. `extra` = html for the right side (actions). */
export const healthStrip = (h, extra = '') => '<div class="health ' + h.status + '">' + badge(h.status, 'Health: ' + h.status) + '<span class="grow">' + esc(h.reasons.join(' · ') || 'No health rule is triggered.') + '</span>' + extra + '</div>';

/** Number tiles: [{ label, value, note?, status?, pct? }]. A status colors the tile's edge and always comes with its note; `pct` adds a progress bar. */
export const tiles = items => '<div class="tiles">' + items.map(t => '<div class="tile' + (t.status ? ' ' + t.status : '') + '"><span>' + esc(t.label) + '</span><b>' + esc(t.value) + '</b>' + (t.pct != null ? meter(t.pct) : '') + (t.status && t.note ? badge(t.status, t.note) : t.note ? '<small>' + esc(t.note) + '</small>' : '') + '</div>').join('') + '</div>';

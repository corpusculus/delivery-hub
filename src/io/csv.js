// CSV export/import in the column layout Excel users know from MS Project's export. Import reads the same columns back.
import { outline } from '../scheduler/schedule.js';

export const CSV_COLUMNS = ['ID', 'WBS', 'Outline level', 'Key', 'Name', 'Duration (days)', 'Start', 'Finish', 'Predecessors', 'Milestone', 'Mode', 'Deadline', '% Complete', 'Total slack (days)', 'Critical', 'Status', 'Assignee'];
// Text starting with = + - @ would run as an Excel formula, so it gets a leading apostrophe; numbers stay numbers.
const q = v => { const s = String(v ?? ''), formula = typeof v !== 'number' && /^[=+\-@]/.test(s); return /[",;\n\r]/.test(s) || formula ? '"' + (formula ? "'" : '') + s.replace(/"/g, '""') + '"' : s; };
const days = (m, per) => Math.round((m / per) * 100) / 100;
const lagText = (lag, per) => (lag ? (lag > 0 ? '+' : '') + days(lag, per) + 'd' : '');

export function toCsv(plan, result) {
  const per = plan.calendar.dayMinutes, rows = outline(plan.tasks.filter(t => !t.excluded)), idOf = new Map(rows.map((r, i) => [r.task.id, i + 1]));
  const lines = [CSV_COLUMNS.map(q).join(',')];
  rows.forEach((r, i) => {
    const t = r.task, s = result.byId.get(t.id);
    const preds = plan.links.filter(l => l.to === t.id && idOf.has(l.from)).map(l => idOf.get(l.from) + (l.type !== 'FS' || l.lag ? l.type : '') + lagText(l.lag, per)).join(';');
    lines.push([i + 1, r.wbs, r.depth + 1, t.key ?? '', t.name, s ? days(s.finish - s.start, per) : '', s?.startDate ?? '', s?.finishDate ?? '', preds, t.milestone ? 'Yes' : 'No', t.mode === 'manual' ? 'Manual' : 'Auto', t.deadline ?? '', t.done ? 100 : t.progress ?? 0, s ? days(s.ts, per) : '', s?.critical ? 'Yes' : 'No', t.status ?? '', t.assignee ?? ''].map(q).join(','));
  });
  return '﻿' + lines.join('\r\n') + '\r\n'; // BOM so Excel reads UTF-8
}

/** RFC 4180 records; the delimiter (comma, semicolon or tab) is taken from the header line. */
export function parseRecords(text) {
  text = text.replace(/^﻿/, '');
  const head = text.slice(0, text.search(/\r?\n|$/)), delim = [',', ';', '\t'].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  const out = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"' && cell === '') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); out.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); out.push(row); }
  return out.filter(r => r.some(c => c.trim() !== ''));
}

/** CSV → outline for importCommand(). Needs at least a Name column; Duration in days, Predecessors like "3FS+2d;5SS". */
export function parseCsv(text, dayMinutes = 480) {
  const [header, ...records] = parseRecords(text);
  if (!header) throw new Error('The file is empty.');
  const col = name => header.findIndex(h => h.trim().toLowerCase() === name.toLowerCase());
  const at = (r, name) => { const i = col(name); return i < 0 ? '' : String(r[i] ?? '').trim().replace(/^'(?=[=+\-@])/, ''); };
  if (col('Name') < 0) throw new Error('The file needs a "Name" column. Export a plan to CSV to see the expected columns.');
  const iso = v => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined), skipped = [], links = [];
  const tasks = records.map((r, i) => {
    const ref = at(r, 'ID') || String(i + 1), dur = Number(at(r, 'Duration (days)').replace(',', '.').replace(/d$/i, ''));
    for (const p of at(r, 'Predecessors').split(/[;,]/).map(s => s.trim()).filter(Boolean)) {
      const m = /^(\d+)\s*(FS|SS|FF|SF)?\s*(?:([+-]\s*\d+(?:[.,]\d+)?)\s*d?)?$/i.exec(p);
      if (!m) { skipped.push('predecessor "' + p + '" on row ' + (i + 2)); continue; }
      links.push({ from: m[1], to: ref, type: (m[2] ?? 'FS').toUpperCase(), lag: m[3] ? Math.round(Number(m[3].replace(/\s/g, '').replace(',', '.')) * dayMinutes) : 0 });
    }
    const milestone = /^(yes|true|1)$/i.test(at(r, 'Milestone')), manual = /^manual/i.test(at(r, 'Mode'));
    return { ref, level: Math.max(1, Number(at(r, 'Outline level')) || 1), name: at(r, 'Name') || 'Task ' + ref, duration: Number.isFinite(dur) ? Math.round(dur * dayMinutes) : dayMinutes, milestone,
      mode: manual ? 'manual' : 'auto', start: iso(at(r, 'Start')), snet: manual ? undefined : iso(at(r, 'Start')), deadline: iso(at(r, 'Deadline')), progress: Math.max(0, Math.min(100, Number(at(r, '% Complete')) || 0)) };
  });
  // A start date only pins tasks the links don't place (otherwise every imported task would get a constraint).
  const placed = new Set(links.map(l => l.to));
  for (const t of tasks) if (placed.has(t.ref)) delete t.snet;
  const refs = new Set(tasks.map(t => t.ref));
  return { tasks, links: links.filter(l => refs.has(l.from) && l.from !== l.to), skipped };
}

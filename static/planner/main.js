// Planner page: holds the plan, runs every edit as a command, recalculates with the engine and redraws.
import { call, openIssue, isLocal } from '../common/backend.js';
import { $, esc, options, dialog, toast, download, pickFile } from '../common/ui.js';
import { schedule, tree, LINK_TYPES } from '../../src/scheduler/schedule.js';
import { history } from '../../src/scheduler/commands.js';
import { changes, changeCount } from '../../src/jira-map.js';
import { parseMspdi, toMspdi } from '../../src/io/mspdi.js';
import { parseCsv, toCsv } from '../../src/io/csv.js';
import { importCommand, backupOf, restoreCommand } from '../../src/io/outline.js';
import { createChart, COLUMNS, parsePredecessors, parseDuration, formatDays, linkText, isoOf } from './gantt.js';
import { saveAll } from './save.js';

const today = () => isoOf(new Date());
const S = { rev: 0, settings: null, loaded: null, hist: null, result: null, pending: null, baselines: [], baseline: null, baselineId: '', view: null, canAdmin: false, drawer: null, saving: false };
const plan = () => S.hist.plan;
const per = () => plan().calendar.dayMinutes;
const task = id => plan().tasks.find(t => t.id === id);
const label = id => { const t = task(id); return t?.key || t?.name || id; };
const chart = createChart($('gantt'), {
  command: run,
  error: msg => toast(msg, 'error'),
  select: id => { removeLabel(); if (S.drawer) { S.drawer = id; drawDrawer(); } },
  details: id => openDrawer(id),
  editLink,
  setPredecessors
});

// ---------------------------------------------------------------- load / refresh

async function load() {
  const res = await call('getPlan');
  Object.assign(S, { rev: res.rev, settings: res.settings, loaded: res.plan, hist: history(res.plan), baselines: res.baselines, canAdmin: res.canAdmin, baseline: null, baselineId: '' });
  S.view = { columns: COLUMNS.filter(c => c.on).map(c => c.name), zoom: 'week', ...res.view };
  $('zoom').value = S.view.zoom;
  chart.setZoom(S.view.zoom);
  $('settingsLink').hidden = !isLocal;
  const notes = [];
  if (!res.settings.startField) notes.push('No Start date field was found in Jira, so only Due dates are written. A project admin can choose the field in the planner settings.');
  if (res.truncated) notes.push('This plan shows the first 5,000 issues only. Narrow the scope in the planner settings.');
  setNotice(notes.join(' '));
  drawBaselines();
  refresh();
}

function refresh() {
  S.result = schedule(plan(), { today: today() });
  S.pending = changes(S.loaded, plan(), S.result);
  const n = changeCount(S.pending), cols = [...S.view.columns, ...(S.baseline && !S.view.columns.includes('bvar') ? ['bvar'] : [])];
  chart.render({ plan: plan(), result: S.result, baseline: S.baseline, critical: $('critical').checked, visible: visibleSet(), columns: cols });
  $('save').toggleAttribute('data-count', n > 0);
  if (n) $('save').dataset.count = n;
  $('save').disabled = S.saving;
  $('undo').disabled = !S.hist.canUndo || S.saving;
  $('redo').disabled = !S.hist.canRedo || S.saving;
  removeLabel();
  drawStatus();
  if (S.drawer) drawDrawer();
}

function removeLabel() {
  const sel = chart.selected(), t = sel && task(sel);
  $('remove').textContent = t?.excluded ? 'Include' : String(sel ?? '').startsWith('new:') ? 'Remove' : 'Exclude';
}

/** Run one command; a refused edit is explained and the chart snaps back. */
function run(cmd) {
  try { S.hist.run(cmd); } catch (e) { toast(e.message, 'error'); }
  refresh();
}

function drawStatus(progress) {
  const r = S.result, tasks = plan().tasks.filter(t => !t.excluded), warn = [...r.byId.values()].filter(x => x.warnings.length).length + r.warnings.length;
  const n = changeCount(S.pending);
  $('status').innerHTML = [
    '<span><b>' + tasks.length + '</b> tasks</span>',
    '<span>Start <b>' + esc(plan().projectStart) + '</b></span>',
    '<span>Finish <b>' + esc(r.finishDate) + '</b></span>',
    '<span><b>' + [...r.byId.values()].filter(x => x.critical && !x.summary).length + '</b> critical</span>',
    warn ? '<span><b>' + warn + '</b> with warnings</span>' : '',
    '<span>' + (progress ?? (n ? '<b>' + n + '</b> unsaved change' + (n === 1 ? '' : 's') + ' (Jira not updated yet)' : 'All changes are in Jira')) + '</span>'
  ].join('');
}

function setNotice(text, kind = '') {
  $('notice').hidden = !text;
  $('notice').textContent = text;
  $('notice').className = 'notice ' + kind;
}

// ---------------------------------------------------------------- filter

function visibleSet() {
  const text = $('filterText').value.trim().toLowerCase(), quick = $('quick').value, r = S.result, p = plan();
  if (quick === 'excluded') return new Set(p.tasks.filter(t => t.excluded).map(t => t.id));
  const match = t => {
    const row = r.byId.get(t.id);
    if (!row) return false;
    if (text && ![t.name, t.key, t.assignee, t.status].some(v => String(v ?? '').toLowerCase().includes(text))) return false;
    if (quick === 'critical') return row.critical && !row.summary;
    if (quick === 'warn') return row.warnings.length > 0;
    if (quick === 'late') return row.warnings.some(w => /^Overdue|after its deadline/.test(w));
    if (quick === 'milestone') return !!t.milestone;
    if (quick === 'open') return !t.done && !row.summary;
    return true;
  };
  const shown = new Set(), byId = new Map(p.tasks.map(t => [t.id, t]));
  for (const t of p.tasks) if (!t.excluded && match(t)) for (let x = t; x && !shown.has(x.id); x = byId.get(x.parent)) shown.add(x.id);
  return shown;
}
$('filterText').addEventListener('input', () => chart.filter(visibleSet()));
$('quick').addEventListener('change', () => chart.filter(visibleSet()));

// ---------------------------------------------------------------- structure editing

const siblings = parent => (tree(plan().tasks.filter(t => !t.excluded)).get(parent ?? null) ?? []);
// shortcut: orders are halved between neighbours; after ~50 moves into the same gap they lose precision — renumber siblings then.
const between = (a, b) => (a == null && b == null ? 0 : a == null ? b - 1 : b == null ? a + 1 : (a + b) / 2);
let newCount = 0;

function addTask(milestone) {
  const sel = task(chart.selected()), parent = sel ? sel.parent ?? null : null, sibs = siblings(parent);
  const i = sel ? sibs.findIndex(t => t.id === sel.id) : sibs.length - 1;
  const id = 'new:' + Date.now().toString(36) + (newCount++);
  // Without links a new task would start at the project start, possibly in the past; it starts today at the earliest.
  const snet = today() > plan().projectStart ? today() : undefined;
  run({ kind: 'add', task: { id, name: milestone ? 'New milestone' : 'New task', parent, order: between(sibs[i]?.order, sibs[i + 1]?.order), duration: milestone ? 0 : per(), milestone, snet } });
  chart.select(id);
  chart.editName(id);
}
function indent() {
  const sel = task(chart.selected());
  if (!sel) return toast('Select a task first.');
  const sibs = siblings(sel.parent), prev = sibs[sibs.findIndex(t => t.id === sel.id) - 1];
  if (!prev) return toast('There is no task above to indent under.');
  run({ kind: 'move', id: sel.id, parent: prev.id, order: between(siblings(prev.id).at(-1)?.order, undefined) });
}
function outdent() {
  const sel = task(chart.selected());
  if (!sel || sel.parent == null) return;
  const parent = task(sel.parent), gs = siblings(parent.parent), j = gs.findIndex(t => t.id === parent.id);
  run({ kind: 'move', id: sel.id, parent: parent.parent ?? null, order: between(parent.order, gs[j + 1]?.order) });
}
function moveBy(step) {
  const sel = task(chart.selected());
  if (!sel) return;
  const sibs = siblings(sel.parent), i = sibs.findIndex(t => t.id === sel.id), j = i + step;
  if (j < 0 || j >= sibs.length) return;
  const order = step < 0 ? between(sibs[j - 1]?.order, sibs[j].order) : between(sibs[j].order, sibs[j + 1]?.order);
  run({ kind: 'move', id: sel.id, parent: sel.parent ?? null, order });
}
function removeSelected() {
  const sel = task(chart.selected());
  if (!sel) return toast('Select a task first.');
  if (sel.id.startsWith('new:')) return run({ kind: 'remove', id: sel.id });
  run({ kind: 'set', id: sel.id, field: 'excluded', value: !sel.excluded });
  if (!sel.excluded) toast(sel.key + ' is excluded from the plan. The Jira issue stays; show it again with "Excluded issues".');
}

function setPredecessors(id, text) {
  const rows = S.result.rows;
  const find = token => {
    if (/^#?\d+$/.test(token)) return rows[Number(token.replace('#', '')) - 1]?.task.id;
    return plan().tasks.find(t => t.key === token)?.id;
  };
  const want = parsePredecessors(text, find, per()), keep = new Set(want.map(w => w.from));
  run({ kind: 'batch', cmds: [
    ...plan().links.filter(l => l.to === id && !keep.has(l.from)).map(l => ({ kind: 'unlink', from: l.from, to: l.to })),
    ...want.map(w => ({ kind: 'link', from: w.from, to: id, type: w.type, lag: w.lag }))
  ] });
}

async function editLink(from, to) {
  const l = plan().links.find(x => x.from === from && x.to === to);
  if (!l) return;
  const names = { FS: 'Finish-to-start', SS: 'Start-to-start', FF: 'Finish-to-finish', SF: 'Start-to-finish' };
  const choice = await dialog('Dependency', '<p>' + esc(label(from)) + ' → ' + esc(label(to)) + '</p>' +
    '<label>Type <select id="linkType">' + options(LINK_TYPES.map(t => [t, names[t]]), l.type) + '</select></label>' +
    '<label>Lag (working days, negative for lead) <input id="linkLag" type="number" step="0.25" value="' + Math.round(l.lag / per() * 100) / 100 + '"></label>',
    [['delete', 'Delete link'], ['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (choice === 'delete') run({ kind: 'unlink', from, to });
  if (choice === 'ok') {
    const lag = Math.round(Number($('linkLag').value) * per());
    if (!Number.isFinite(lag)) return toast('Lag must be a number.', 'error');
    run({ kind: 'link', from, to, type: $('linkType').value, lag });
  }
}

// ---------------------------------------------------------------- drawer

function openDrawer(id) { S.drawer = id ?? chart.selected(); if (!S.drawer) return toast('Select a task first.'); $('drawer').hidden = false; drawDrawer(); }
function drawDrawer() {
  const t = task(S.drawer), el = $('drawer');
  if (!t) { el.hidden = true; S.drawer = null; return; }
  const r = S.result.byId.get(t.id), p = per(), b = S.baseline?.get(t.id), summary = !!r?.summary;
  const row = (name, html) => '<div class="row"><span>' + name + '</span><div>' + html + '</div></div>';
  const preds = plan().links.filter(l => l.to === t.id), succs = plan().links.filter(l => l.from === t.id);
  el.innerHTML = '<button class="close" id="drawerClose" aria-label="Close details">×</button>' +
    '<h3>' + esc(t.name) + '</h3><div class="muted">' + (t.key ? '<button class="link" id="openIssue">' + esc(t.key) + '</button> · ' : 'Created in Jira when you save · ') + esc([t.type, t.status, t.assignee].filter(Boolean).join(' · ')) + '</div>' +
    '<h4>Schedule</h4>' +
    row('Name', '<input type="text" data-f="name" value="' + esc(t.name) + '">') +
    (summary ? row('Dates', esc(r.startDate + ' → ' + r.finishDate) + ' <span class="muted">(from subtasks)</span>') :
      row('Mode', '<select data-f="mode">' + options([['auto', 'Automatic (from links)'], ['manual', 'Manual (fixed dates)']], t.mode) + '</select>') +
      row('Duration', '<input type="text" data-f="duration" value="' + (t.milestone ? '0d' : formatDays(t.duration, p)) + '">') +
      (t.mode === 'manual' ? row('Start', '<input type="date" data-f="start" value="' + esc(t.start ?? r?.startDate ?? '') + '">')
        : row('No earlier than', '<input type="date" data-f="snet" value="' + esc(t.snet ?? '') + '">')) +
      row('Milestone', '<input type="checkbox" data-f="milestone"' + (t.milestone ? ' checked' : '') + '>') +
      row('Progress', '<input type="number" min="0" max="100" data-f="progress" value="' + (t.progress ?? 0) + '"' + (t.done ? ' disabled title="Done in Jira"' : '') + '>')) +
    row('Deadline', '<input type="date" data-f="deadline" value="' + esc(t.deadline ?? '') + '">') +
    (r ? row('Planned', esc(r.startDate + ' → ' + r.finishDate)) + row('Slack', 'total ' + formatDays(r.ts, p) + ', free ' + formatDays(r.fs, p) + (r.critical ? ' · <b>critical</b>' : '')) : '') +
    (b ? row('Baseline', esc(b[1] + ' → ' + b[2])) : '') +
    (t.estimate || t.spent ? row('Effort', (t.estimate ? round(t.estimate / 60) + ' h estimated' : '') + (t.spent ? (t.estimate ? ', ' : '') + round(t.spent / 60) + ' h logged' : '')) : '') +
    (r?.warnings.length ? '<h4>Warnings</h4>' + r.warnings.map(w => '<div class="warn">⚠ ' + esc(w) + '</div>').join('') : '') +
    (summary ? '' : '<h4>Predecessors</h4><table>' + preds.map(l => '<tr data-from="' + esc(l.from) + '"><td>' + esc(label(l.from)) + '</td><td><select data-l="type">' + options(LINK_TYPES.map(x => [x, x]), l.type) + '</select></td><td><input data-l="lag" type="number" step="0.25" title="Lag in days" value="' + Math.round(l.lag / p * 100) / 100 + '"></td><td><button class="icon" data-l="del" aria-label="Remove link">×</button></td></tr>').join('') + '</table>' +
      '<div class="row"><span>Add</span><div><input type="text" id="addPred" list="taskKeys" placeholder="Key or #row, e.g. ADMS-3 SS+2d"></div></div><datalist id="taskKeys">' + plan().tasks.filter(x => x.key && x.id !== t.id).slice(0, 2000).map(x => '<option value="' + esc(x.key) + '">' + esc(x.name) + '</option>').join('') + '</datalist>') +
    (succs.length ? '<h4>Successors</h4>' + succs.map(l => '<div>' + esc(linkText({ ...l, from: l.to }, label, p)) + '</div>').join('') : '');

  $('drawerClose').onclick = () => { S.drawer = null; el.hidden = true; };
  if ($('openIssue')) $('openIssue').onclick = () => openIssue(t.key);
  for (const input of el.querySelectorAll('[data-f]')) input.onchange = () => {
    const f = input.dataset.f, v = input.type === 'checkbox' ? input.checked : input.value;
    if (f === 'duration') {
      const m = parseDuration(v, p);
      if (!Number.isFinite(m)) return toast('Write a duration like 5, 5d, 4h or 2w.', 'error');
      return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'duration', value: m }, { kind: 'set', id: t.id, field: 'milestone', value: m === 0 }] });
    }
    if (f === 'progress') return run({ kind: 'set', id: t.id, field: f, value: Number(v) });
    if (f === 'mode') return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'mode', value: v }, ...(v === 'manual' && r ? [{ kind: 'set', id: t.id, field: 'start', value: r.startDate }] : [])] });
    if (f === 'milestone') return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'milestone', value: v }, ...(!v && !t.duration ? [{ kind: 'set', id: t.id, field: 'duration', value: p }] : [])] });
    run({ kind: 'set', id: t.id, field: f, value: ['start', 'snet', 'deadline'].includes(f) ? v || undefined : v });
  };
  for (const tr of el.querySelectorAll('tr[data-from]')) {
    const from = tr.dataset.from, l = preds.find(x => x.from === from);
    tr.querySelector('[data-l=type]').onchange = e => run({ kind: 'link', from, to: t.id, type: e.target.value, lag: l.lag });
    tr.querySelector('[data-l=lag]').onchange = e => run({ kind: 'link', from, to: t.id, type: l.type, lag: Math.round(Number(e.target.value) * p) || 0 });
    tr.querySelector('[data-l=del]').onclick = () => run({ kind: 'unlink', from, to: t.id });
  }
  if ($('addPred')) $('addPred').onchange = e => {
    try { setPredecessors(t.id, [...preds.map(l => linkText(l, label, p)), e.target.value].join(', ')); } catch (err) { toast(err.message, 'error'); }
  };
}
const round = v => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- save

async function save() {
  if (S.saving) return;
  if (!changeCount(S.pending)) return toast('Nothing to save: Jira already has this plan.');
  S.saving = true; refresh();
  try {
    const out = await saveAll({ call, rev: S.rev, loaded: S.loaded, plan: plan(), onProgress: (done, total) => drawStatus('Saving to Jira… ' + done + ' / ' + total) });
    S.rev = out.rev; S.loaded = out.loaded; S.hist.reset(out.plan);
    if (out.failed.length) {
      await dialog('Some changes were not saved', '<p>Jira refused these. They stay as unsaved changes; fix the cause and save again.</p><ul>' +
        out.failed.slice(0, 50).map(f => '<li><b>' + esc(f.what) + '</b>: ' + esc(f.error) + '</li>').join('') + '</ul>' + (out.failed.length > 50 ? '<p>…and ' + (out.failed.length - 50) + ' more.</p>' : ''));
    } else toast('Saved to Jira.');
  } catch (e) {
    if (e.code === 'stale') {
      const c = await dialog('Someone else saved this plan', '<p>' + esc(e.message) + '</p>', [['export', 'Export my version (JSON)'], ['reload', 'Reload', true]]);
      if (c === 'export') exportAs('json');
      else if (c === 'reload') { S.saving = false; return load(); }
    } else toast(e.message, 'error');
  } finally { S.saving = false; refresh(); }
}

// ---------------------------------------------------------------- baselines

function drawBaselines() {
  $('baseline').innerHTML = options([['', 'None'], ...S.baselines.map(b => [b.id, b.name + ' (' + b.at.slice(0, 10) + ')'])], S.baselineId);
  $('deleteBaseline').hidden = !S.baselineId;
}
async function showBaseline(id) {
  S.baselineId = id; S.baseline = null;
  if (id) S.baseline = new Map((await call('getBaseline', { id })).rows.map(r => [r[0], r]));
  drawBaselines(); refresh();
}
async function saveBaseline() {
  if (S.pending.create.length) return toast('Save the new tasks to Jira first, so the baseline can refer to their issues.', 'error');
  const c = await dialog('Save baseline', '<p>A baseline is a snapshot of today\'s planned dates, kept to compare against later.</p><label>Name <input id="baselineName" value="Baseline ' + (S.baselines.length + 1) + '"></label>', [['cancel', 'Cancel'], ['ok', 'Save baseline', true]]);
  if (c !== 'ok') return;
  const rows = [...S.result.byId.entries()].filter(([id]) => !id.startsWith('new:')).map(([id, r]) => [id, r.startDate, r.finishDate, r.finish - r.start]);
  try {
    const { baseline } = await call('saveBaseline', { name: $('baselineName').value, rows });
    S.baselines.push(baseline);
    await showBaseline(baseline.id);
    toast('Baseline saved.');
  } catch (e) { toast(e.message, 'error'); }
}
async function deleteBaseline() {
  const b = S.baselines.find(x => x.id === S.baselineId);
  if (!b || (await dialog('Delete baseline', '<p>Delete "' + esc(b.name) + '"? This cannot be undone.</p>', [['cancel', 'Cancel'], ['ok', 'Delete', true]])) !== 'ok') return;
  try { S.baselines = (await call('deleteBaseline', { id: b.id })).baselines; await showBaseline(''); } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- import / export

const fileBase = () => (plan().tasks.find(t => t.key)?.key.split('-')[0] ?? 'plan') + '-' + today();
function exportAs(kind) {
  if (kind === 'xml') download(fileBase() + '.xml', toMspdi(plan(), S.result, fileBase()), 'application/xml');
  if (kind === 'csv') download(fileBase() + '.csv', toCsv(plan(), S.result), 'text/csv');
  if (kind === 'json') download(fileBase() + '.json', JSON.stringify(backupOf(plan(), S.settings), null, 1), 'application/json');
}
async function importFrom(kind) {
  const text = await pickFile(kind === 'xml' ? '.xml' : kind === 'csv' ? '.csv,.txt' : '.json');
  if (text == null) return;
  try {
    if (kind === 'json') {
      const { cmd, matched, missing } = restoreCommand(JSON.parse(text), plan());
      if ((await dialog('Restore backup', '<p>Restores dates, durations, links and the outline of <b>' + matched + '</b> issues' + (missing ? '; ' + missing + ' issues in the backup are not in this plan and are skipped' : '') + '. You can undo it, and nothing reaches Jira until you save.</p>', [['cancel', 'Cancel'], ['ok', 'Restore', true]])) === 'ok') run(cmd);
      return;
    }
    const parsed = kind === 'xml' ? parseMspdi(text) : parseCsv(text, per());
    const { cmd, count, links, dropped } = importCommand(parsed, plan());
    const cal = parsed.calendar;
    const c = await dialog('Import ' + (kind === 'xml' ? 'Microsoft Project plan' : 'CSV'),
      '<p><b>' + count + '</b> tasks and <b>' + links + '</b> dependencies' + (parsed.name ? ' from "' + esc(parsed.name) + '"' : '') + '. They are added at the end of the plan and become Jira issues when you save.</p>' +
      (dropped ? '<p class="muted">' + dropped + ' links to summary tasks are left out; link the tasks inside them instead.</p>' : '') +
      (parsed.skipped.length ? '<p>Not imported:</p><ul>' + parsed.skipped.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
      (cal && S.canAdmin ? '<label class="check"><input type="checkbox" id="useCal"> Also use the file\'s calendar (' + cal.week.filter(Boolean).length + ' working days a week, ' + cal.holidays.length + ' holidays)' + (parsed.projectStart ? ' and start date ' + esc(parsed.projectStart) : '') + ' for this project</label>' : ''),
      [['cancel', 'Cancel'], ['ok', 'Import ' + count + ' tasks', true]]);
    if (c !== 'ok') return;
    if ($('useCal')?.checked) {
      const { settings } = await call('saveSettings', { settings: { ...S.settings, calendar: cal, ...(parsed.projectStart ? { projectStart: parsed.projectStart } : {}) } });
      S.settings = settings;
      S.hist.reset({ ...plan(), calendar: settings.calendar, projectStart: settings.projectStart });
    }
    run(cmd);
    toast('Imported ' + count + ' tasks. Review them, then Save to create the Jira issues.');
  } catch (e) { toast(e.message, 'error'); }
}

async function chooseColumns() {
  const c = await dialog('Columns', COLUMNS.map(col => '<label class="check"><input type="checkbox" name="col" value="' + col.name + '"' + (S.view.columns.includes(col.name) ? ' checked' : '') + (col.name === 'text' ? ' disabled' : '') + '> ' + esc(col.label) + '</label>').join(''), [['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (c !== 'ok') return;
  S.view.columns = COLUMNS.map(x => x.name).filter(n => n === 'text' || document.querySelector('#dialog input[value="' + n + '"]').checked);
  saveView();
  refresh();
}
const saveView = () => call('saveView', { view: S.view }).catch(e => toast(e.message, 'error'));

// ---------------------------------------------------------------- wiring

$('save').onclick = save;
$('undo').onclick = () => { S.hist.undo(); refresh(); };
$('redo').onclick = () => { S.hist.redo(); refresh(); };
$('addTask').onclick = () => addTask(false);
$('addMilestone').onclick = () => addTask(true);
$('indent').onclick = indent;
$('outdent').onclick = outdent;
$('moveUp').onclick = () => moveBy(-1);
$('moveDown').onclick = () => moveBy(1);
$('remove').onclick = removeSelected;
$('details').onclick = () => openDrawer();
$('zoom').onchange = e => { S.view.zoom = e.target.value; chart.setZoom(S.view.zoom); saveView(); };
$('today').onclick = () => chart.showToday();
$('critical').onchange = refresh;
$('baseline').onchange = e => showBaseline(e.target.value).catch(err => toast(err.message, 'error'));
$('saveBaseline').onclick = saveBaseline;
$('deleteBaseline').onclick = deleteBaseline;
$('columns').onclick = chooseColumns;
$('import').onchange = e => { const k = e.target.value; e.target.value = ''; if (k) importFrom(k); };
$('export').onchange = e => { const k = e.target.value; e.target.value = ''; if (k) exportAs(k); };

addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || chart.isEditing() || $('dialog').open;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); save(); return; }
  if (typing || !S.hist) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? S.hist.redo() : S.hist.undo(); refresh(); }
  else if (mod && k === 'y') { e.preventDefault(); S.hist.redo(); refresh(); }
  else if (e.altKey && e.shiftKey && e.key.startsWith('Arrow')) { e.preventDefault(); ({ ArrowRight: indent, ArrowLeft: outdent, ArrowUp: () => moveBy(-1), ArrowDown: () => moveBy(1) })[e.key](); }
  else if (e.key === 'Insert') addTask(false);
  else if (e.key === 'Delete' && chart.selected()) removeSelected();
});
addEventListener('beforeunload', e => { if (S.pending && changeCount(S.pending)) e.preventDefault(); });

load().catch(e => { setNotice(e.message, 'error'); $('gantt').innerHTML = ''; });

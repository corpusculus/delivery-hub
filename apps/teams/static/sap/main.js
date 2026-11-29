// SAP export page, opened inside the planner page (#sap): one timesheet per person for a half-month period, cost center rules, and the Excel download.
// Company-wide, so it shows every live team at once; the backend decides who sees whom (see getSap in src/service.js).
import { call } from '../common/backend.js';
import { $, esc, modal, options } from '../common/ui.js';
import { shiftPeriod, sheetRows } from '../../src/shared/timesheet.js';
import { toXlsx } from './xlsx.js';

document.querySelector('main').insertAdjacentHTML('afterend', '<main id="sapMain"><section class="hero"><div><h1>SAP export</h1><p>Worked hours per person, cost center and day, from Jira work logs. Sent to SAP for the 1st–20th and the 21st–end of each month.</p></div><div class="row"><button id="sapBack" type="button">← Planner</button></div></section><div id="sapView"><p class="empty">Loading…</p></div></main>');

let data = null, rules = [], group = '', dirty = false, busy = false, pending = null, projects = null; // projects: Jira projects with their work types, for the rule pickers

/** A yes/no question in the page's dialog (browser confirm() is blocked inside Jira's app frame). */
function ask(title, text, label, action) {
  pending = action;
  modal(title, '<p>' + esc(text) + '</p><div class="actions"><button data-dismiss>Cancel</button><button class="primary" id="sapConfirm">' + esc(label) + '</button></div>');
}
const unsaved = action => (dirty ? ask('Discard rule changes?', 'Your rule changes are not saved yet.', 'Discard', () => { dirty = false; action(); }) : action());

const fmtDate = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const num = h => (h ? String(h) : '');
const panel = (title, intro, body, tools = '') => '<section class="panel"><div class="section-head"><div><h2>' + title + '</h2><p>' + intro + '</p></div><div class="row">' + tools + '</div></div><div class="content">' + body + '</div></section>';

async function load(key) {
  try {
    $('sapView').innerHTML = '<p class="empty">Reading Jira work logs…</p>';
    data = await call('getSap', key ? { period: key } : {});
    rules = structuredClone(data.rules).map(r => ({ project: '', types: [], jql: '', ...r })); group = data.exportGroup; dirty = false;
    render();
    // The pickers fill in after the page shows, instead of holding it up.
    if (data.access === 'export' && !projects) call('sapProjects').then(r => { projects = r.projects; render(); }, () => { projects = []; });
  } catch (e) { $('sapView').innerHTML = '<div class="error-panel">' + esc(e.message) + '</div>'; }
}

function render() {
  const p = data.period, canExport = data.access === 'export';
  const bar = '<div class="period-bar"><div class="period"><button class="arrow" data-shift="-1" aria-label="Previous period">‹</button><b>' + fmtDate(p.from) + ' – ' + fmtDate(p.to) + '</b><button class="arrow" data-shift="1" aria-label="Next period">›</button></div>' +
    (canExport && !data.notLive ? '<button class="primary" id="sapExport">Export to Excel</button>' : '') + '</div>';
  $('sapView').innerHTML = bar + (data.notLive ? '<p class="empty">The SAP export reads Jira work logs, so it starts working once a team is live.</p>' : problemsPanel() + changesPanel() + sheetsPanel()) + rulesPanel();
}

function problemsPanel() {
  const list = data.problems;
  if (!list.length) return panel('Ready to export', 'Every day adds up to the working hours, and every work log has a cost center.', '');
  const kind = { unmatched: 'No cost center', mismatch: 'Hours don’t add up', noTeam: 'Not in a team' };
  return panel(list.length + ' problem' + (list.length === 1 ? '' : 's'), 'Fix these in Jira (work logs) or below (rules), then reload. You can still export.',
    '<div class="scroll"><table class="data"><thead><tr><th>Person</th><th>Problem</th><th>Details</th></tr></thead><tbody>' +
    list.map(x => '<tr><td>' + esc(x.name) + '</td><td>' + kind[x.kind] + '</td><td>' + esc(x.text) + '</td></tr>').join('') + '</tbody></table></div>');
}

function changesPanel() {
  const e = data.exported;
  if (!e) return '';
  const when = new Date(e.at).toLocaleString('en-GB');
  if (!e.changes.length) return panel('Exported ' + when, 'Nothing changed since.', '');
  return panel(e.changes.length + ' change' + (e.changes.length === 1 ? '' : 's') + ' since the export on ' + when, 'Correct these in SAP, or export again.',
    '<div class="scroll"><table class="data"><thead><tr><th>Person</th><th>Row</th><th>Day</th><th>Sent (h)</th><th>Now (h)</th></tr></thead><tbody>' +
    e.changes.map(c => '<tr><td>' + esc(c.name) + '</td><td>' + esc(c.row) + '</td><td>' + fmtDate(c.date) + '</td><td>' + c.was + '</td><td>' + c.now + '</td></tr>').join('') + '</tbody></table></div>');
}

function sheetsPanel() {
  const bad = new Set(data.problems.map(x => x.accountId));
  const sheet = s => '<details' + (data.sheets.length === 1 ? ' open' : '') + '><summary><b>' + esc(s.name) + '</b> · ' + s.total + ' h of ' + Math.round(s.expected.reduce((a, h) => a + h, 0) * 100) / 100 + ' h' + (bad.has(s.accountId) ? ' · <span class="late">check</span>' : '') + '</summary>' +
    '<div class="scroll"><table class="data"><thead><tr><th>Activity</th><th>Cost center</th>' + s.days.map(d => '<th>' + Number(d.slice(8)) + '</th>').join('') + '<th>Total</th></tr></thead><tbody>' +
    s.rows.map(r => '<tr><td>' + esc(r.label) + '</td><td>' + esc(r.costCenter) + '</td>' + r.hours.map(h => '<td>' + num(h) + '</td>').join('') + '<td><b>' + r.total + '</b></td></tr>').join('') +
    '<tr><td><b>Total</b></td><td></td>' + s.totals.map((h, i) => '<td' + (h !== s.expected[i] ? ' class="late"' : '') + '>' + num(h) + '</td>').join('') + '<td><b>' + s.total + '</b></td></tr>' +
    '<tr><td class="sub">Expected</td><td></td>' + s.expected.map(h => '<td class="sub">' + num(h) + '</td>').join('') + '<td></td></tr></tbody></table></div></details>';
  return panel('Timesheets', data.sheets.length + ' people', data.sheets.map(sheet).join('') || '<p class="empty">Nobody logged time in this period.</p>');
}

function rulesPanel() {
  const edit = data.access === 'export', ro = edit ? '' : ' disabled';
  const input = (i, k, attrs = '') => '<input data-rule="' + i + '" data-key="' + k + '" value="' + esc(rules[i][k]) + '"' + attrs + ro + '>';
  const projectOf = key => projects?.find(p => p.key === key);
  const projectPick = (r, i) => {
    const list = [['', 'Any project'], ...(projects ?? []).map(p => [p.key, p.name + ' (' + p.key + ')'])];
    if (r.project && !projectOf(r.project)) list.push([r.project, r.project]); // not loaded yet, or no longer visible
    return '<select data-rule="' + i + '" data-key="project" aria-label="Project"' + ro + '>' + options(list, r.project) + '</select>';
  };
  // Work types of the chosen project as checkboxes; none ticked means every work type.
  const typePick = (r, i) => {
    const names = [...new Set([...(projectOf(r.project)?.types ?? []), ...r.types])];
    if (!names.length) return '<span class="sub">' + (r.project ? 'All' : 'Pick a project first') + '</span>';
    return '<div class="checks">' + names.map(t => '<label><input type="checkbox" data-rule="' + i + '" data-type="' + esc(t) + '"' + (r.types.includes(t) ? ' checked' : '') + ro + '> ' + esc(t) + '</label>').join('') + '</div>';
  };
  const rows = rules.map((r, i) => '<tr><td>' + input(i, 'name', ' aria-label="Name"') + '</td><td>' + input(i, 'costCenter', ' aria-label="Cost center" size="8"') + '</td><td>' + input(i, 'from', ' type="date" aria-label="Valid from"') + '</td><td>' + input(i, 'to', ' type="date" aria-label="Valid to"') + '</td>' +
    '<td>' + projectPick(r, i) + '</td><td>' + typePick(r, i) + '</td><td>' + input(i, 'jql', ' aria-label="Extra JQL (optional)" placeholder="optional" size="24"') + '</td>' +
    (edit ? '<td class="row"><button type="button" data-up="' + i + '" aria-label="Move up"' + (i ? '' : ' disabled') + '>↑</button><button type="button" data-remove="' + i + '" aria-label="Remove rule">×</button></td>' : '') + '</tr>').join('');
  const groupField = '<p><label>SAP export group (Jira group allowed to export and change rules) <input id="sapGroup" value="' + esc(group) + '"' + (data.admin ? '' : ' disabled') + '></label>' + (data.admin ? '' : ' <span class="sub">Only Jira administrators change it.</span>') + '</p>';
  return panel('Cost center rules', 'Checked from the top: a work log gets the first rule that matches its issue and whose dates include its day. A rule matches issues in its project, of the ticked work types (none ticked: all), and found by its extra JQL if you add one, for example <code>parent = ACME-12</code> or <code>labels = sales</code>. To change a cost center number, set “valid to” on the old rule and add a new one. Time off comes from each team’s time-off issues and needs no rule.',
    '<div class="scroll"><table class="data"><thead><tr><th>Name</th><th>Cost center</th><th>Valid from</th><th>Valid to</th><th>Project</th><th>Work types</th><th>Extra JQL</th>' + (edit ? '<th></th>' : '') + '</tr></thead><tbody>' + (rows || '<tr><td colspan="8" class="sub">No rules yet: every work log is Unassigned.</td></tr>') + '</tbody></table></div>' +
    (edit ? '<p class="row"><button type="button" id="sapAdd">＋ Add rule</button><button class="primary" id="sapSave"' + (dirty ? '' : ' disabled') + '>Save rules</button></p>' + groupField : ''));
}

async function exportNow() {
  busy = true;
  try {
    const r = await call('exportSap', { period: data.period.key }), p = r.period;
    const bytes = toXlsx(r.sheets.map(s => ({ name: s.name, rows: sheetRows(s, p) })));
    const half = p.from.slice(8) === '01' ? '1-20' : '21-' + p.to.slice(8);
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })), download: 'SAP ' + p.from.slice(0, 7) + ' ' + half + '.xlsx' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000); // revoking at once can cancel the download in some browsers
    busy = false;
    await load(p.key);
  } catch (e) { modal('Export failed', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
  finally { busy = false; }
}

async function saveRules() {
  busy = true;
  try {
    const saved = await call('saveSap', { rules, exportGroup: group });
    dirty = false;
    await load(data.period.key);
    if (saved) $('sapView').insertAdjacentHTML('afterbegin', '<p class="sub" role="status">Rules saved.</p>');
  } catch (e) { modal('Rules not saved', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
  finally { busy = false; }
}

$('sapMain').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || busy) return;
  if (b.id === 'sapBack') return unsaved(() => { location.hash = ''; });
  if (b.dataset.shift) return unsaved(() => load(shiftPeriod(data.period.key, Number(b.dataset.shift)).key));
  if (b.id === 'sapExport') return data.problems.length ? ask('Export anyway?', data.problems.length + ' problem' + (data.problems.length === 1 ? ' is' : 's are') + ' still open. The file shows the hours as they are now.', 'Export', exportNow) : void exportNow();
  if (b.id === 'sapSave') return void saveRules();
  if (b.id === 'sapAdd') rules.push({ name: '', costCenter: '', from: '', to: '', project: '', types: [], jql: '' });
  else if (b.dataset.up) { const i = Number(b.dataset.up); [rules[i - 1], rules[i]] = [rules[i], rules[i - 1]]; }
  else if (b.dataset.remove) rules.splice(Number(b.dataset.remove), 1);
  else return;
  dirty = true; render();
});
$('sapMain').addEventListener('input', e => {
  if (e.target.id === 'sapGroup') group = e.target.value;
  else if (e.target.dataset.type) {
    const r = rules[Number(e.target.dataset.rule)], t = e.target.dataset.type;
    r.types = e.target.checked ? [...r.types, t] : r.types.filter(x => x !== t);
  } else if (e.target.dataset.key === 'project') {
    Object.assign(rules[Number(e.target.dataset.rule)], { project: e.target.value, types: [] });
    dirty = true;
    return render(); // show the new project's work types
  } else if (e.target.dataset.rule) rules[Number(e.target.dataset.rule)][e.target.dataset.key] = e.target.value;
  else return;
  dirty = true; $('sapSave').disabled = false;
});
$('modal').addEventListener('click', e => {
  if (location.hash !== '#sap') return;
  if (e.target.closest('[data-dismiss]')) { pending = null; $('modal').close(); }
  if (e.target.closest('#sapConfirm') && pending) { const run = pending; pending = null; $('modal').close(); run(); }
});
// Opened again from the planner: show fresh data.
addEventListener('hashchange', () => { if (location.hash === '#sap' && !dirty) load(data?.period.key); });
load();

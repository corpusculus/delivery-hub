// The planner's other tabs: network diagram, resources, costs, risks, reports and history. Each draws from the app's state.
import { esc, options, dialog, toast, download, fmtDate } from '../common/ui.js';
import { chart, heatmap, tiles, badge, meter, healthStrip, STATUS } from '../common/charts.js';
import { layout, NODE } from '../../src/scheduler/network.js';
import { resourceLoad, overallocations, bucketLoad, level, recommend } from '../../src/scheduler/resources.js';
import { taskCosts, actualCosts, earnedValue, monthly, costAlerts, planBudget } from '../../src/scheduler/cost.js';
import { isoAdd, DAY_MS } from '../../src/scheduler/calendar.js';
import { scheduleQuality, health, planMetrics, insights, DEFAULT_HEALTH_RULES } from '../../src/scheduler/quality.js';
import { simulate } from '../../src/scheduler/montecarlo.js';
import { effortPatch } from '../../src/scheduler/effort.js';
import { formatDays } from './gantt.js';
import { decideBooking, bookingActions } from '../common/bookings.js';

const money = v => (v == null || !Number.isFinite(v) ? '–' : Math.round(v).toLocaleString());
const ratio = v => (v == null || !Number.isFinite(v) ? '–' : (Math.round(v * 100) / 100).toFixed(2));
const weekOf = iso => isoAdd(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));
const risksOpen = raid => raid.filter(r => r.kind === 'risk' && !r.done);
const score = r => (r.probability ?? 0) * (r.impact ?? 0);
const scoreStatus = s => (s >= 15 ? 'red' : s >= 8 ? 'amber' : 'green');
/** Status of a performance index (CPI, SPI): 1 is on plan. */
const perf = v => (v == null || !Number.isFinite(v) ? null : v < 0.9 ? 'red' : v < 0.95 ? 'amber' : 'green');
/** An index in a table: the number with its status mark. */
const index = v => (perf(v) ? badge(perf(v), ratio(v)) : '–');
const dayMonth = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

// ---------------------------------------------------------------- network diagram

function network(el, app) {
  const p = app.plan(), r = app.result(), g = layout(p, r), per = app.per();
  // Columns wrap into bands as wide as the page, so a long chain reads like lines of text instead of one strip to scroll.
  // shortcut: bands are sized when the tab is drawn, not when the window is resized; redraw on resize if that matters.
  const stepX = NODE.w + NODE.gapX, stepY = NODE.h + NODE.gapY, PAD = 24, GUT = 48;
  const perBand = Math.max(1, Math.floor((el.clientWidth - 70 - 2 * PAD + NODE.gapX) / stepX)), bandOf = n => Math.floor(n.col / perBand);
  const rows = [], top = [];
  for (const n of g.nodes) rows[bandOf(n)] = Math.max(rows[bandOf(n)] ?? 0, n.row + 1);
  let H = 0;
  rows.forEach((n, b) => { top[b] = H + (b ? GUT : 0); H = top[b] + n * stepY - NODE.gapY; });
  const W = 2 * PAD + Math.min(perBand, Math.max(0, ...g.nodes.map(n => n.col + 1))) * stepX - NODE.gapX;
  const pos = new Map(g.nodes.map(n => [n.id, { x: PAD + (n.col % perBand) * stepX, y: top[bandOf(n)] + n.row * stepY, band: bandOf(n) }]));
  const open = id => !app.task(id).done;
  const edges = g.edges.map((e, i) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return '';
    const x1 = a.x + NODE.w, y1 = a.y + NODE.h / 2, x2 = b.x, y2 = b.y + NODE.h / 2, mx = (x1 + x2) / 2, crit = e.critical && open(e.to);
    // To a later band: out to the right, along the gutter above that band, and in from the left (always between columns, never across a box).
    const d = a.band === b.band ? 'M' + x1 + ',' + y1 + ' C' + mx + ',' + y1 + ' ' + mx + ',' + y2 + ' ' + x2 + ',' + y2
      : 'M' + x1 + ',' + y1 + ' H' + (x1 + 14) + ' V' + (top[b.band] - GUT / 2 + (i % 5 - 2) * 4) + ' H' + (x2 - 14) + ' V' + y2 + ' H' + x2;
    return '<path d="' + d + '" class="edge' + (crit ? ' crit' : '') + '" marker-end="url(#arrow' + (crit ? 'c' : '') + ')"><title>' + esc(app.label(e.from) + ' → ' + app.label(e.to) + ' ' + e.type) + '</title></path>';
  }).join('');
  const nodes = g.nodes.map(n => {
    const t = app.task(n.id), s = r.byId.get(n.id), at = pos.get(n.id), day = iso => dayMonth.format(new Date(iso + 'T00:00'));
    return '<g class="node' + (s.critical && !t.done ? ' crit' : '') + (t.done ? ' done' : '') + (t.milestone ? ' ms' : '') + '" data-id="' + esc(n.id) + '" transform="translate(' + at.x + ',' + at.y + ')"><rect width="' + NODE.w + '" height="' + NODE.h + '" rx="6"/>' +
      '<text x="8" y="17" class="k">' + esc(t.key ?? 'new') + ' · ' + formatDays(s.finish - s.start, per) + (t.done ? ' · done' : '') + '</text><text x="8" y="35" class="n">' + esc(t.name.length > 26 ? t.name.slice(0, 25) + '…' : t.name) + '</text>' +
      '<text x="8" y="53" class="d">' + day(s.startDate) + ' → ' + day(s.finishDate) + ' · slack ' + formatDays(s.ts, per) + '</text><title>' + esc(t.name) + '</title></g>';
  }).join('');
  el.innerHTML = '<div class="section"><p class="muted">Tasks in dependency order, left to right, then on to the next line. Red: open tasks on the critical path. Green: done. Click a task to select it in the Gantt.</p>' +
    (g.nodes.length ? '<div class="net"><svg width="' + W + '" height="' + H + '" role="img" aria-label="Network diagram"><defs><marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L8,4 L0,8z" fill="#84948d"/></marker><marker id="arrowc" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L8,4 L0,8z" fill="#b5553c"/></marker></defs>' + edges + nodes + '</svg></div>' : '<p>No scheduled tasks yet.</p>') + '</div>';
  el.querySelectorAll('.node').forEach(n => (n.onclick = () => app.goTo(n.dataset.id)));
}

// ---------------------------------------------------------------- resources

function resources(el, app) {
  const p = app.plan(), r = app.result(), dir = app.resources(), unit = app.ui.resUnit ?? 'week';
  const used = new Set(p.tasks.flatMap(t => (t.assignments ?? []).map(a => a.resource)));
  const list = [...dir, ...[...used].filter(id => !dir.some(x => x.id === id)).map(id => ({ id, name: app.resName(id) + (id.startsWith('file:') ? '' : ' (not in directory)'), units: 100, absences: [], generic: id.startsWith('file:') }))];
  const opts = app.capacityOpts(), load = resourceLoad(p, r, list, opts), b = bucketLoad(load, unit), over = overallocations(load);
  const shown = list.filter(x => app.ui.resAll || used.has(x.id));
  const sel = app.selected(), st = sel && app.task(sel), sr = sel && r.byId.get(sel);
  const skills = [...new Set(dir.flatMap(x => (x.skills ?? []).map(s => s.skill)))].sort();
  const recs = st && sr && !sr.summary ? recommend(dir, load, { from: sr.startDate, to: sr.finishDate }, { skill: app.ui.skill || undefined }) : [];
  const bookings = (app.bookings() ?? []).filter(x => x.project === app.projectKey());
  el.innerHTML = '<div class="section">' +
    '<div class="row-actions"><label>Per <select id="resUnit">' + options([['week', 'Week'], ['month', 'Month']], unit) + '</select></label><label class="check"><input type="checkbox" id="resAll"' + (app.ui.resAll ? ' checked' : '') + '> Everyone in the directory</label>' +
    '<button id="levelBtn">Level resources</button><button id="clearLevel">Clear leveling</button><button id="bookBtn">Request booking</button></div>' +
    overbooked(over, load, app) +
    '<h3>Workload (% of capacity)</h3>' +
    heatmap({ rows: shown.map(x => x.id), cols: b.buckets, rowLabel: id => list.find(x => x.id === id)?.name ?? id, colLabel: c => (unit === 'month' ? c : c.slice(5)),
      cell: (id, c) => { const row = b.rows.get(id), i = b.buckets.indexOf(c), d = row.demand[i], cap = row.capacity[i], other = row.elsewhere[i], note = other ? ' (' + Math.round(other / 60) + ' h taken by other projects)' : ''; if (!d && cap) return { value: 0, text: '', title: Math.round(cap / 60) + ' h free' + note }; const pct = cap ? Math.round(d / cap * 100) : Infinity; return { value: cap ? d / cap : 1, over: d > cap + 1, text: cap ? pct + '' : other ? 'full' : 'away', title: (unit === 'month' ? c : 'Week of ' + c) + ': ' + Math.round(d / 60) + ' h planned / ' + Math.round(cap / 60) + ' h available' + note }; } }) +
    '<p class="muted">Each cell: planned hours as a share of available hours: working days, minus absences, times the person\'s max units, minus what other projects plan or have booked for them. An approved booking for this project sets the share instead. ▲ red = over capacity. Other projects count as of when their plan was last opened or saved.</p>' +
    '<div class="panel-grid"><div><h3>Staffing suggestions' + (st ? ' for ' + esc(app.label(sel)) : '') + '</h3>' +
    (st && sr && !sr.summary ? '<div class="row-actions"><label>Skill <select id="skill">' + options([['', 'Any'], ...skills.map(s => [s, s])], app.ui.skill) + '</select></label></div><table class="data"><tr><th>Person</th><th>Score</th><th class="l">Why</th><th></th></tr>' +
      recs.slice(0, 8).map(x => '<tr><td>' + esc(x.name) + '</td><td>' + x.score + '</td><td class="l">' + esc(x.reasons.join(' · ')) + '</td><td><button data-assign="' + esc(x.resource) + '">Assign</button></td></tr>').join('') + '</table>'
      : '<p class="muted">Select a task in the Gantt to see who could do it.</p>') +
    '</div><div><h3>Booking requests for this project</h3><p class="muted">A booking asks resource managers for a share of someone\'s time. Approved, it sets that person\'s share here and reserves it from other projects.</p>' + (bookings.length ? '<table class="data"><tr><th>Person</th><th>From</th><th>To</th><th>Units</th><th>Status</th><th class="l">Note</th><th></th></tr>' +
      bookings.map(x => '<tr><td>' + esc(app.resName(x.resource)) + '</td><td>' + fmtDate(x.from) + '</td><td>' + fmtDate(x.to) + '</td><td>' + x.units + '%</td><td>' + esc(x.status) + '</td><td class="l">' + esc(x.note) + '</td><td>' +
        bookingActions(x, { manage: app.roles().manageResources, me: app.S.me }) + '</td></tr>').join('') + '</table>' : '<p class="muted">None yet.</p>') + '</div></div></div>';

  el.querySelector('#resUnit').onchange = e => { app.ui.resUnit = e.target.value; resources(el, app); };
  el.querySelector('#resAll').onchange = e => { app.ui.resAll = e.target.checked; resources(el, app); };
  const skill = el.querySelector('#skill');
  if (skill) skill.onchange = e => { app.ui.skill = e.target.value; resources(el, app); };
  el.querySelectorAll('[data-assign]').forEach(btn => (btn.onclick = () => {
    const t = app.task(sel), list2 = [...(t.assignments ?? []), { resource: btn.dataset.assign, units: 100, role: t.assignments?.length ? 'contributor' : 'primary' }];
    app.run({ kind: 'patch', id: sel, patch: effortPatch(t, 'assignments', list2) }); resources(el, app);
  }));
  el.querySelector('#levelBtn').onclick = async () => {
    const { delays, unresolved } = level(p, dir, { today: app.today(), absences: app.absences(), ...opts });
    const moved = [...delays].filter(([, d]) => d > 0);
    const c = await dialog('Level resources', moved.length ? '<p>To remove overallocation, these tasks wait (lower priority and more slack wait first; manual, fixed and started tasks never move):</p><table class="data"><tr><th class="l">Task</th><th>Delay</th></tr>' +
      moved.map(([id, d]) => '<tr><td class="l">' + esc(app.label(id) + ' ' + app.task(id).name) + '</td><td>' + formatDays(d, app.per()) + '</td></tr>').join('') + '</table>' + (unresolved.length ? '<p>' + unresolved.length + ' clashes remain on tasks that may not move.</p>' : '')
      : '<p>' + (unresolved.length ? unresolved.length + ' clashes are on tasks that may not move (manual, fixed or started).' : 'Nothing to level.') + '</p>', moved.length ? [['cancel', 'Cancel'], ['ok', 'Apply leveling', true]] : [['close', 'Close']]);
    if (c !== 'ok') return;
    app.run({ kind: 'batch', cmds: p.tasks.filter(t => (t.levelDelay ?? 0) !== (delays.get(t.id) ?? 0) && !t.external).map(t => ({ kind: 'set', id: t.id, field: 'levelDelay', value: delays.get(t.id) ?? 0 })) });
    resources(el, app);
  };
  el.querySelector('#clearLevel').onclick = () => { app.run({ kind: 'batch', cmds: p.tasks.filter(t => t.levelDelay).map(t => ({ kind: 'set', id: t.id, field: 'levelDelay', value: 0 })) }); resources(el, app); };
  el.querySelector('#bookBtn').onclick = async () => {
    const c = await dialog('Request a booking', '<label>Person <select id="bRes">' + options(dir.map(x => [x.id, x.name + (x.role ? ' · ' + x.role : '')])) + '</select></label><label>From <input type="date" id="bFrom" value="' + app.today() + '"></label><label>To <input type="date" id="bTo" value="' + r.finishDate + '"></label><label>Units (%) <input type="number" id="bUnits" min="1" max="100" value="50"></label><label>Note <input id="bNote"></label>', [['cancel', 'Cancel'], ['ok', 'Send request', true]]);
    if (c !== 'ok') return;
    try { await app.call('requestBooking', { booking: { resource: document.getElementById('bRes').value, from: document.getElementById('bFrom').value, to: document.getElementById('bTo').value, units: Number(document.getElementById('bUnits').value), note: document.getElementById('bNote').value, project: app.projectKey() } }); await app.reloadOrg(); resources(el, app); toast('Booking requested.'); } catch (e) { toast(e.message, 'error'); }
  };
  el.querySelectorAll('[data-bk]').forEach(btn => (btn.onclick = async () => {
    const [id, decision] = btn.dataset.bk.split(':'), b = app.bookings().find(x => x.id === id);
    try { if (await decideBooking(b, decision, { cal: r.cal, loads: app.S.elsewhere, bookings: app.bookings(), person: dir.find(x => x.id === b.resource) })) { await app.reloadOrg(); resources(el, app); } } catch (e) { toast(e.message, 'error'); }
  }));
}

/** Overbooked stretches, worst first: what other projects take, what this plan fits and what is over, against the time the person has. */
function overbooked(over, load, app) {
  if (!over.length) return '<p>' + badge('green', 'No one is overallocated') + '</p>';
  const h = m => Math.round(m / 60) + ' h', sum = (row, k, o) => { let x = 0; for (let i = load.days.indexOf(o.from); i <= load.days.indexOf(o.to); i++) x += row[k][i]; return x; };
  const rows = over.map(o => { const row = load.rows.get(o.resource); return { o, need: sum(row, 'demand', o), has: sum(row, 'capacity', o), other: sum(row, 'elsewhere', o) }; }).sort((a, b) => (b.need - b.has) - (a.need - a.has));
  const pct = (v, total) => (v / total * 100).toFixed(1) + '%';
  const item = ({ o, need, has, other }) => {
    const total = Math.max(other + need, other + has, 1), fits = Math.min(need, has);
    return '<li><span class="ob-who"><b>' + esc(app.resName(o.resource)) + '</b><small>' + fmtDate(o.from) + (o.to !== o.from ? ' → ' + fmtDate(o.to) : '') + '</small></span>' +
      '<span class="ob-bar" role="img" aria-label="' + esc(h(other) + ' on other projects, ' + h(need) + ' planned here, ' + h(has) + ' available here') + '">' +
      (other ? '<i class="other" style="width:' + pct(other, total) + '"></i>' : '') + (fits ? '<i class="fits" style="width:' + pct(fits, total) + '"></i>' : '') + '<i class="over" style="width:' + pct(need - fits, total) + '"></i>' +
      '<b class="limit" style="left:' + pct(other + has, total) + '"></b></span>' +
      '<span class="ob-text">' + h(need) + ' planned, ' + (has ? h(has) + ' free' : other ? 'no time left' : 'away') + (other ? ' · ' + h(other) + ' on other projects' : '') + '</span></li>';
  };
  return '<div class="overbook"><div class="ob-head">' + badge('red', over.length + ' overbooked stretch' + (over.length > 1 ? 'es' : '')) +
    '<span class="ob-legend"><span><i class="other"></i>Other projects</span><span><i class="fits"></i>This project</span><span><i class="over"></i>Over</span><span><b class="limit"></b>What the person has</span></span></div>' +
    '<ul>' + rows.slice(0, 8).map(item).join('') + '</ul>' + (rows.length > 8 ? '<p class="muted">…and ' + (rows.length - 8) + ' more.</p>' : '') + '</div>';
}

// ---------------------------------------------------------------- costs

async function costs(el, app) {
  if (!app.roles().seeCosts) { el.innerHTML = '<div class="section"><p>Costs are visible to this Jira project\'s administrators, and to finance viewers and resource managers (set by a Jira admin on the portfolio page).</p></div>'; return; }
  el.innerHTML = '<div class="section"><p class="muted">Loading time logged in Jira…</p></div>';
  const p = app.plan(), r = app.result(), dir = app.resources(), actuals = await app.actuals();
  const c = taskCosts(p, r, dir), act = actualCosts(p, actuals, dir), base = app.baseline();
  const evm = earnedValue(p, r, { baseline: base, costs: c, actual: act, statusDate: app.today() }), pr = evm.project;
  const budget = app.settings().budget ?? planBudget(p);
  const alerts = costAlerts({ evm, budget, plan: p }), months = monthly(p, r, dir, { actuals, statusDate: app.today() }), tot = c.get('project');
  const summaries = app.result().rows.filter(o => o.summary && o.depth === 0);
  el.innerHTML = '<div class="section">' +
    (evm.noBaseline ? '<p class="notice">No baseline is shown, so earned value uses today\'s plan as the budget at completion. Save or pick a baseline for real variances.</p>' : '') +
    tiles([{ label: 'Budget', value: money(budget) }, { label: 'Planned cost (BAC)', value: money(pr.bac) }, { label: 'Estimate at completion', value: money(pr.eac), status: budget ? (pr.eac > budget ? 'red' : 'green') : null, note: budget ? (pr.eac > budget ? 'over budget' : 'within budget') : '' },
      { label: 'Actual cost', value: money(pr.ac) }, { label: 'CPI', value: ratio(pr.cpi), status: perf(pr.cpi), note: 'cost performance' },
      { label: 'SPI', value: ratio(pr.spi), status: perf(pr.spi), note: 'schedule performance' },
      { label: 'Billable / non-billable', value: money(tot.billable) + ' / ' + money(tot.nonBillable) }]) +
    (alerts.length ? '<h3>Alerts</h3>' + alerts.map(a => '<div>' + badge(a.severity === 'high' ? 'red' : 'amber', a.severity) + ' ' + esc(a.text) + '</div>').join('') : '') +
    '<div class="panel-grid">' +
    chart({ title: 'Cost per month', labels: months.map(m => m.month), series: [{ name: 'Planned', kind: 'bar', values: months.map(m => m.planned) }, { name: 'Actual', kind: 'bar', values: months.map(m => m.actual) }] }) +
    chart({ title: 'Cumulative cost (S-curve)', labels: months.map(m => m.month), series: [{ name: 'Planned', values: months.map(m => m.cumulativePlanned) }, { name: 'Actual', values: months.map(m => (m.month <= app.today().slice(0, 7) ? m.cumulativeActual : null)) }] }) +
    '</div><h3>Earned value by phase</h3><table class="data"><tr><th>Phase</th><th class="l">Earned</th><th>BAC</th><th>PV</th><th>EV</th><th>AC</th><th>CPI</th><th>SPI</th><th>EAC</th><th>VAC</th></tr>' +
    [...summaries.map(o => [o.task.name, evm.byTask.get(o.task.id)]), ['Project', pr]].map(([n, m]) => m ? '<tr><td>' + esc(n) + '</td><td class="l">' + (m.bac ? meter(m.ev / m.bac * 100) + Math.round(m.ev / m.bac * 100) + '%' : '') + '</td><td>' + money(m.bac) + '</td><td>' + money(m.pv) + '</td><td>' + money(m.ev) + '</td><td>' + money(m.ac) + '</td><td>' + index(m.cpi) + '</td><td>' + index(m.spi) + '</td><td>' + money(m.eac) + '</td><td>' + money(m.vac) + '</td></tr>' : '').join('') + '</table>' +
    (act.unknownAuthors.length ? '<p class="muted">Time logged by people not in the resource directory is costed at 0: ' + act.unknownAuthors.length + ' people.</p>' : '') +
    '<div class="row-actions" style="margin-top:12px"><button id="finCsv">Export financials (CSV)</button></div></div>';
  el.querySelector('#finCsv').onclick = () => {
    const code = app.settings().costCode ?? '', q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [['Cost code', 'Key', 'Task', 'Planned labor', 'Fixed and material', 'Planned total', 'Actual', 'Budget', 'BAC', 'EAC'].map(q).join(',')];
    for (const o of app.result().rows) { const t = o.task, x = c.get(t.id), a = act.byTask.get(t.id), m = evm.byTask.get(t.id); rows.push([code, t.key ?? '', '  '.repeat(o.depth) + t.name, x?.labor, x?.fixed, x?.total, a?.cost ?? 0, t.budget ?? '', m?.bac, m?.eac].map(q).join(',')); }
    download(app.fileBase() + '-financials.csv', '﻿' + rows.join('\r\n'), 'text/csv');
  };
}

// ---------------------------------------------------------------- risks, RAID, change requests, gates

function risks(el, app) {
  const raid = app.raid(), p = app.plan(), kinds = { risk: 'Risk', assumption: 'Assumption', issue: 'Issue', dependency: 'Dependency', change: 'Change request' };
  const filter = app.ui.raidKind ?? '', shown = raid.filter(x => !filter || x.kind === filter);
  const open = risksOpen(raid), exposure = open.reduce((s, x) => s + ((x.probability ?? 0) / 5) * (x.cost ?? 0), 0), days = open.reduce((s, x) => s + ((x.probability ?? 0) / 5) * (x.days ?? 0), 0);
  const cells = (pr, im) => open.filter(x => x.probability === pr && x.impact === im);
  const gates = p.tasks.filter(t => t.milestone && t.gate);
  const keyOf = id => app.task(id)?.key ?? id;
  el.innerHTML = '<div class="section">' +
    tiles([{ label: 'Open risks', value: String(open.length) }, { label: 'High risks (score ≥ 15)', value: String(open.filter(x => score(x) >= 15).length), status: open.some(x => score(x) >= 15) ? 'red' : 'green', note: open.some(x => score(x) >= 15) ? 'needs attention' : 'none' },
      { label: 'Expected cost exposure', value: money(exposure) }, { label: 'Expected delay exposure', value: Math.round(days) + ' days' }, { label: 'Open change requests', value: String(raid.filter(x => x.kind === 'change' && !x.done).length) }]) +
    '<div class="panel-grid"><div><h3>Risk matrix (open risks)</h3><table class="matrix"><tr><th></th>' + [1, 2, 3, 4, 5].map(i => '<th>Impact ' + i + '</th>').join('') + '</tr>' +
    [5, 4, 3, 2, 1].map(pr => '<tr><th>Probability ' + pr + '</th>' + [1, 2, 3, 4, 5].map(im => { const n = cells(pr, im), s = scoreStatus(pr * im); return '<td style="background:' + STATUS[s] + '22;border:2px solid ' + STATUS[s] + '" title="' + esc(n.map(x => x.key + ' ' + x.name).join('\n')) + '">' + (n.length || '') + '</td>'; }).join('') + '</tr>').join('') + '</table>' +
    '<p class="muted">Border colour: green score &lt; 8, amber 8–14, red ≥ 15 (probability × impact).</p></div>' +
    '<div><h3>Stage gates</h3>' + (gates.length ? '<table class="data"><tr><th class="l">Milestone</th><th>Planned</th><th>Gate</th><th></th></tr>' + gates.map(t => {
      const s = app.result().byId.get(t.id), g = t.gate, started = p.links.filter(l => l.from === t.id).map(l => app.task(l.to)).filter(x => x && (x.statusCategory === 'indeterminate' || x.done) && g.status !== 'approved');
      return '<tr><td class="l">' + esc((t.key ?? '') + ' ' + t.name) + (started.length ? '<br>' + badge('amber', started.length + ' later task(s) started before approval') : '') + '</td><td>' + fmtDate(s?.finishDate) + '</td><td>' + badge(g.status === 'approved' ? 'green' : g.status === 'rejected' ? 'red' : 'amber', g.status) + '</td><td>' +
        (app.canAdmin() && !String(t.id).startsWith('new:') ? '<button data-gate="' + t.id + ':approved">Approve</button><button data-gate="' + t.id + ':rejected">Reject</button>' : '') + '</td></tr>';
    }).join('') + '</table>' : '<p class="muted">Mark a milestone as a stage gate in its details.</p>') + '</div></div>' +
    '<h3>RAID log</h3><div class="row-actions"><select id="raidKind">' + options([['', 'All'], ...Object.entries(kinds)], filter) + '</select><button id="raidNew" class="primary">New…</button><span class="muted">Each item is a Jira issue (labelled raid-… or change-request) with its own workflow and comments.</span></div>' +
    '<table class="data"><tr><th class="l">Key</th><th class="l">Title</th><th class="l">Type</th><th>P</th><th>I</th><th>Score</th><th class="l">Owner</th><th class="l">Status</th><th class="l">Affects</th><th class="l">Mitigation</th></tr>' +
    shown.map(x => '<tr data-raid="' + x.id + '"><td class="l"><button class="link" data-open="' + esc(x.key) + '">' + esc(x.key) + '</button></td><td class="l">' + esc(x.name) + '</td><td class="l">' + kinds[x.kind] + '</td><td>' + esc(x.probability ?? '') + '</td><td>' + esc(x.impact ?? '') + '</td><td>' + (score(x) ? badge(scoreStatus(score(x)), String(score(x))) : '') + '</td><td class="l">' + esc(x.assignee) + '</td><td class="l">' + esc(x.status) + '</td><td class="l">' + esc(x.tasks.map(keyOf).join(', ')) + '</td><td class="l">' + esc(x.mitigation) + ' <button class="link" data-edit="' + x.id + '">Edit</button></td></tr>').join('') + '</table></div>';

  el.querySelector('#raidKind').onchange = e => { app.ui.raidKind = e.target.value; risks(el, app); };
  el.querySelectorAll('[data-open]').forEach(b => (b.onclick = () => app.openIssue(b.dataset.open)));
  el.querySelectorAll('[data-gate]').forEach(b => (b.onclick = async () => {
    const [id, decision] = b.dataset.gate.split(':');
    try {
      const { gate, rev } = await app.call('decideGate', { id, decision });
      // Only our own write moved the revision: keep saving. A bigger jump means someone else saved too, so the next save is refused.
      if (rev === app.S.rev + 1) app.S.rev = rev;
      app.patchLocal(id, { gate }); risks(el, app); toast('Gate ' + decision + '.');
    } catch (e) { toast(e.message, 'error'); }
  }));
  const form = x => '<label>Probability (1–5) <input type="number" id="rP" min="1" max="5" value="' + esc(x?.probability ?? '') + '"></label><label>Impact (1–5) <input type="number" id="rI" min="1" max="5" value="' + esc(x?.impact ?? '') + '"></label>' +
    '<label>Cost impact <input type="number" id="rC" min="0" value="' + esc(x?.cost ?? '') + '"></label><label>Delay impact (days) <input type="number" id="rD" min="0" value="' + esc(x?.days ?? '') + '"></label>' +
    '<label>Affected tasks (keys) <input id="rT" value="' + esc((x?.tasks ?? []).map(keyOf).join(', ')) + '"></label><label>Mitigation / notes <textarea id="rM">' + esc(x?.mitigation ?? '') + '</textarea></label>';
  const read = () => { const v = id => document.getElementById(id).value; return { probability: v('rP') || null, impact: v('rI') || null, cost: v('rC') || null, days: v('rD') || null, mitigation: v('rM'), tasks: v('rT').split(/[,\s]+/).filter(Boolean).map(k => p.tasks.find(t => t.key === k.toUpperCase())?.id).filter(Boolean) }; };
  el.querySelector('#raidNew').onclick = async () => {
    const c = await dialog('New RAID item or change request', '<label>Type <select id="rK">' + options(Object.entries(kinds), filter || 'risk') + '</select></label><label>Title <input id="rN"></label>' + form(null), [['cancel', 'Cancel'], ['ok', 'Create in Jira', true]]);
    if (c !== 'ok') return;
    try { await app.call('createRaid', { kind: document.getElementById('rK').value, name: document.getElementById('rN').value, raid: read() }); await app.reloadRaid(); risks(el, app); toast('Created in Jira.'); } catch (e) { toast(e.message, 'error'); }
  };
  el.querySelectorAll('[data-edit]').forEach(b => (b.onclick = async () => {
    const x = raid.find(y => y.id === b.dataset.edit);
    if ((await dialog(x.key + ' ' + x.name, form(x), [['cancel', 'Cancel'], ['ok', 'Save', true]])) !== 'ok') return;
    try { await app.call('updateRaid', { id: x.id, raid: read() }); await app.reloadRaid(); risks(el, app); } catch (e) { toast(e.message, 'error'); }
  }));
}

// ---------------------------------------------------------------- reports

function reports(el, app) {
  const p = app.plan(), r = app.result(), base = app.baseline(), today = app.today(), per = app.per(), dir = app.resources();
  const load = resourceLoad(p, r, dir, app.capacityOpts()), over = overallocations(load);
  const metrics = { ...planMetrics(p, r, { today, baseline: base }), highRisks: risksOpen(app.raid()).filter(x => score(x) >= 15).length, ...(app.ui.evm ?? {}) };
  const h = health(metrics, app.settings().healthRules ?? DEFAULT_HEALTH_RULES), ins = insights(p, r, { today, baseline: base, overallocations: over, cpi: app.ui.evm?.cpi });
  const quality = scheduleQuality(p, r, { today, baseline: base });
  const milestones = p.tasks.filter(t => t.milestone && r.byId.get(t.id)).map(t => ({ t, s: r.byId.get(t.id), b: base?.get(t.id) }));
  // Burn-up: work (task days) finished by week from Jira resolution dates, against the total scope.
  const leaves = p.tasks.filter(t => { const s = r.byId.get(t.id); return s && !s.summary && !t.external; }), scope = leaves.reduce((s, t) => s + (t.duration ?? 0), 0) / per;
  const weeks = []; for (let w = weekOf(p.projectStart); w <= weekOf(r.finishDate) && weeks.length < 260; w = isoAdd(w, 7)) weeks.push(w);
  const doneBy = w => leaves.filter(t => t.done && (t.resolved ?? today) <= isoAdd(w, 6)).reduce((s, t) => s + (t.duration ?? 0), 0) / per;
  const past = weeks.filter(w => w <= today);
  const mc = app.ui.mc;
  const milestoneTable = '<table class="data"><tr><th class="l">Milestone</th><th>Planned</th><th>Baseline</th><th>Variance</th><th>Deadline</th><th>Slack</th>' + (mc ? '<th>P80</th>' : '') + '<th class="l">Status</th></tr>' +
    milestones.map(({ t, s, b }) => '<tr><td class="l">' + esc((t.key ?? '') + ' ' + t.name) + '</td><td>' + fmtDate(s.finishDate) + '</td><td>' + (b ? fmtDate(b[2]) : '–') + '</td><td>' + (b ? formatDays(r.cal.toWorkEnd(s.finishDate) - r.cal.toWorkEnd(b[2]), per) : '–') + '</td><td>' + fmtDate(t.deadline) + '</td><td>' + formatDays(s.ts, per) + '</td>' + (mc ? '<td>' + fmtDate(mc.milestones.get(t.id)?.p80) + '</td>' : '') +
      '<td class="l">' + (t.done ? badge('green', 'done') : s.ts < 0 || (t.deadline && s.finishDate > t.deadline) ? badge('red', 'at risk') : s.ts < 5 * per ? badge('amber', 'tight') : badge('green', 'on track')) + '</td></tr>').join('') + '</table>';
  el.innerHTML = '<div class="section">' +
    healthStrip(h, '<button id="statusReport" class="primary">Weekly status report</button><button id="printGantt">Printable plan (HTML/PDF)</button><button id="mcRun">Run Monte Carlo forecast</button>') +
    tiles([{ label: 'Planned finish', value: fmtDate(r.finishDate) }, { label: 'Finish vs baseline', value: metrics.finishVarianceDays == null ? '–' : (metrics.finishVarianceDays > 0 ? '+' : '') + metrics.finishVarianceDays + ' days' }, { label: '% complete', value: metrics.percentComplete + '%', pct: metrics.percentComplete },
      { label: 'Overdue tasks', value: String(metrics.overdueTasks) }, { label: 'Late milestones', value: String(metrics.lateMilestones) }, { label: 'Critical tasks', value: String(metrics.criticalTasks) }]) +
    '<div class="panel-grid"><div><h3>Insights</h3>' + (ins.length ? ins.map(x => '<div>' + badge(x.severity === 'high' ? 'red' : x.severity === 'medium' ? 'amber' : 'green', x.severity) + ' ' + esc(x.text) + '</div>').join('') : '<p class="muted">Nothing to flag.</p>') + '</div><div><h3>Milestones</h3>' + milestoneTable + '</div></div>' +
    (mc ? '<h3>Monte Carlo forecast (' + mc.runs + ' runs)</h3>' + tiles([{ label: 'P50 finish', value: fmtDate(mc.finish.p50) }, { label: 'P80 finish', value: fmtDate(mc.finish.p80) }, { label: 'P90 finish', value: fmtDate(mc.finish.p90) }, { label: 'Deterministic finish', value: fmtDate(r.finishDate) }]) +
      chart({ title: 'Finish date distribution', labels: mc.histogram.map(x => x.date), series: [{ name: 'Runs', kind: 'bar', values: mc.histogram.map(x => x.count) }], height: 180 }) +
      '<table class="data"><tr><th class="l">Most often critical</th><th>Share of runs</th></tr>' + [...mc.criticality].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, v]) => '<tr><td class="l">' + esc(app.label(id) + ' ' + (app.task(id)?.name ?? '')) + '</td><td>' + Math.round(v * 100) + '%</td></tr>').join('') + '</table>' : '') +
    '<div class="panel-grid">' + chart({ title: 'Burn-up (task days)', labels: weeks.map(w => w.slice(5)), series: [{ name: 'Scope', values: weeks.map(() => Math.round(scope)) }, { name: 'Completed', values: weeks.map(w => (w <= today ? Math.round(doneBy(w)) : null)) }] }) +
      chart({ title: 'Burn-down (task days remaining)', labels: past.map(w => w.slice(5)), series: [{ name: 'Remaining', values: past.map(w => Math.round(scope - doneBy(w))) }] }) + '</div>' +
    '<div class="panel-grid"><div><h3>Schedule quality</h3><table class="data"><tr><th class="l">Check</th><th>Found</th><th>Share</th><th>Limit</th><th class="l">Result</th></tr>' +
    quality.map(q => '<tr><td class="l">' + esc(q.label) + '</td><td>' + q.count + ' / ' + q.total + '</td><td>' + Math.round(q.pct) + '%</td><td>' + q.threshold + '%</td><td class="l">' + badge(q.pass ? 'green' : 'amber', q.pass ? 'pass' : 'review') + (q.ids?.length && !q.pass ? ' <span class="muted">' + esc(q.ids.slice(0, 6).map(app.label).join(', ')) + '</span>' : '') + '</td></tr>').join('') + '</table></div>' +
    '<div><h3>Resource utilization by month (% of capacity)</h3>' + utilization(app, load) + '</div></div></div>';

  el.querySelector('#mcRun').onclick = () => { toast('Running 300 simulations…'); setTimeout(() => { app.ui.mc = simulate(p, { runs: 300, today, absences: app.absences() }); reports(el, app); }, 30); };
  el.querySelector('#statusReport').onclick = () => statusReport(app, { h, ins, milestones, metrics });
  el.querySelector('#printGantt').onclick = () => download(app.fileBase() + '-plan.html', printable(app), 'text/html');
}

function utilization(app, load) {
  const b = bucketLoad(load, 'month'), rows = app.resources().filter(x => b.rows.get(x.id)?.demand.some(Boolean));
  if (!rows.length) return '<p class="muted">No one is assigned yet.</p>';
  return heatmap({ rows: rows.map(x => x.id), cols: b.buckets, rowLabel: app.resName, cell: (id, c) => {
    const row = b.rows.get(id), i = b.buckets.indexOf(c), d = row.demand[i], cap = row.capacity[i];
    return d ? { value: cap ? d / cap : 1, over: d > cap + 1, text: cap ? Math.round(d / cap * 100) + '' : 'away', title: c + ': ' + Math.round(d / 60) + ' h planned / ' + Math.round(cap / 60) + ' h available' } : { value: 0, text: '', title: 'free' };
  } });
}

function statusReport(app, { h, ins, milestones, metrics }) {
  const p = app.plan(), r = app.result(), today = app.today(), from = isoAdd(today, -7), next = isoAdd(today, 14);
  const done = p.tasks.filter(t => t.resolved && t.resolved >= from && t.resolved <= today);
  const coming = p.tasks.filter(t => { const s = r.byId.get(t.id); return s && !s.summary && !t.done && s.startDate <= next && s.finishDate >= today; });
  const top = risksOpen(app.raid()).sort((a, b) => score(b) - score(a)).slice(0, 5);
  const li = items => '<ul>' + (items.length ? items.join('') : '<li>None.</li>') + '</ul>';
  const html = '<h1>' + esc(app.projectKey()) + ' status — week of ' + weekOf(today) + '</h1><p><b>Health: ' + h.status.toUpperCase() + '</b>' + (h.reasons.length ? ' (' + esc(h.reasons.join('; ')) + ')' : '') + '. Planned finish ' + r.finishDate +
    (metrics.finishVarianceDays != null ? ' (' + (metrics.finishVarianceDays > 0 ? '+' : '') + metrics.finishVarianceDays + ' working days vs baseline)' : '') + '. ' + metrics.percentComplete + '% complete.</p>' +
    '<h2>Completed last 7 days</h2>' + li(done.map(t => '<li>' + esc(t.key + ' ' + t.name) + '</li>')) +
    '<h2>In progress or starting in the next 14 days</h2>' + li(coming.map(t => { const s = r.byId.get(t.id); return '<li>' + esc(t.key + ' ' + t.name) + ' — ' + s.startDate + ' → ' + s.finishDate + (t.assignee ? ', ' + esc(t.assignee) : '') + '</li>'; })) +
    '<h2>Milestones</h2>' + li(milestones.filter(m => !m.t.done).map(({ t, s, b }) => '<li>' + esc(t.name) + ': ' + s.finishDate + (b ? ' (baseline ' + b[2] + ')' : '') + (t.deadline ? ', deadline ' + esc(t.deadline) : '') + '</li>')) +
    '<h2>Top risks</h2>' + li(top.map(x => '<li>' + esc(x.key + ' ' + x.name) + ' — P' + esc(x.probability) + ' × I' + esc(x.impact) + (x.mitigation ? ': ' + esc(x.mitigation) : '') + '</li>')) +
    '<h2>Attention</h2>' + li(ins.slice(0, 8).map(x => '<li>' + esc(x.text) + '</li>'));
  const doc = '<!doctype html><meta charset="utf-8"><title>Status report</title><style>body{font:14px/1.5 -apple-system,Segoe UI,sans-serif;max-width:760px;margin:24px auto;color:#1e332c}h1{font-size:20px}h2{font-size:15px;margin-top:20px}</style>' + html;
  dialog('Weekly status report', '<div class="report">' + html + '</div>', [['download', 'Download (HTML)'], ['copy', 'Copy text'], ['close', 'Close', true]]).then(c => {
    if (c === 'download') download(app.fileBase() + '-status.html', doc, 'text/html');
    if (c === 'copy') { const d = document.createElement('div'); d.innerHTML = html; navigator.clipboard?.writeText(d.innerText).then(() => toast('Copied.'), () => toast('Copy is blocked here; use Download.', 'error')); }
  });
}

/** A self-contained HTML page with the task table and an SVG timeline, for printing to PDF. */
function printable(app) {
  const p = app.plan(), r = app.result(), rows = r.rows.filter(o => r.byId.get(o.task.id));
  const t0 = Date.parse(p.projectStart), t1 = Date.parse(r.finishDate) + DAY_MS, W = 700, rh = 20;
  const x = d => Math.round(((Date.parse(d) - t0) / (t1 - t0)) * W);
  const bars = rows.map((o, i) => { const s = r.byId.get(o.task.id), y = i * rh + 4, a = x(s.startDate), b = Math.max(a + 2, x(isoAdd(s.finishDate, 1))); return o.task.milestone ? '<path d="M' + a + ',' + (y + 6) + ' l6,6 l-6,6 l-6,-6z" fill="#3f524b"/>' : '<rect x="' + a + '" y="' + (y + 3) + '" width="' + (b - a) + '" height="' + (o.summary ? 6 : 12) + '" rx="2" fill="' + (s.critical ? '#b5553c' : o.summary ? '#3f524b' : '#86a3c0') + '"/>'; }).join('');
  const table = rows.map(o => { const s = r.byId.get(o.task.id); return '<tr><td>' + o.wbs + '</td><td>' + esc(o.task.key ?? '') + '</td><td style="padding-left:' + o.depth * 12 + 'px">' + esc(o.task.name) + '</td><td>' + s.startDate + '</td><td>' + s.finishDate + '</td></tr>'; }).join('');
  return '<!doctype html><meta charset="utf-8"><title>' + esc(app.projectKey()) + ' plan</title><style>@page{size:A3 landscape;margin:10mm}body{font:11px -apple-system,Segoe UI,sans-serif;color:#1e332c}.wrap{display:flex;gap:8px}table{border-collapse:collapse}td{height:' + (rh - 1) + 'px;padding:0 6px;border-bottom:1px solid #eee;white-space:nowrap}</style>' +
    '<h2>' + esc(app.projectKey()) + ' — ' + p.projectStart + ' to ' + r.finishDate + ' (printed ' + app.today() + ')</h2><p>Red bars are critical. Use your browser\'s Print → Save as PDF.</p><div class="wrap"><table>' + table + '</table><svg width="' + W + '" height="' + rows.length * rh + '">' + bars + '</svg></div><script>print()</script>';
}

// ---------------------------------------------------------------- history: audit, baselines, scenarios and approvals

async function historyView(el, app) {
  el.innerHTML = '<div class="section"><p class="muted">Loading…</p></div>';
  const audit = await app.call('getAudit', { month: app.ui.auditMonth });
  const bl = app.baselines(), all = app.scenarios(), admin = app.canAdmin();
  const sc = app.ui.approvalsOnly ? all.filter(x => x.status === 'submitted') : all;
  el.innerHTML = '<div class="section">' +
    '<div class="panel-grid"><div><h3>Scenarios and change requests</h3><p class="muted">A scenario keeps edits apart from the live plan. Open one to edit or compare it; a project admin publishes it into the plan.' + (app.settings().requireApproval ? ' This project requires approval: other users\' saves become change requests here.' : '') + '</p>' +
    '<div class="row-actions"><button id="newScenario">New scenario from the live plan</button>' +
    (admin ? '<label class="check"><input type="checkbox" id="approvalsOnly"' + (app.ui.approvalsOnly ? ' checked' : '') + '> Awaiting approval</label>' : '') + '</div>' +
    (sc.length ? '<table class="data"><tr><th class="l">Name</th><th>Changes</th><th class="l">Status</th><th>Saved</th><th></th></tr>' + sc.map(x => '<tr><td class="l">' + esc(x.name) + (x.note ? '<br><span class="muted">' + esc(x.note) + '</span>' : '') + '</td><td>' + x.count + '</td><td class="l">' + badge(x.status === 'approved' || x.status === 'published' ? 'green' : x.status === 'rejected' ? 'red' : 'amber', x.status) + '</td><td>' + fmtDate(x.at) + '</td><td>' +
      '<button data-sc="open:' + x.id + '">Open</button>' + (admin && x.status === 'submitted' ? '<button data-sc="approved:' + x.id + '">Approve</button><button data-sc="rejected:' + x.id + '">Reject</button>' : '') + '<button data-sc="delete:' + x.id + '">Delete</button></td></tr>').join('') + '</table>' : '<p class="muted">No scenarios yet.</p>') +
    '</div><div><h3>Baselines</h3>' + (bl.length ? '<table class="data"><tr><th class="l">Name</th><th>Saved</th><th>Tasks</th><th class="l">Approval</th><th></th></tr>' + bl.map(b => '<tr><td class="l">' + esc(b.name) + '</td><td>' + fmtDate(b.at) + '</td><td>' + b.count + '</td><td class="l">' + (b.approvedBy ? badge('green', 'approved ' + fmtDate(b.approvedAt)) : badge('amber', 'draft')) + '</td><td>' + (admin ? '<button data-bl="' + b.id + ':' + (b.approvedBy ? 0 : 1) + '">' + (b.approvedBy ? 'Withdraw approval' : 'Approve') + '</button>' : '') + '</td></tr>').join('') + '</table>' +
      '<div class="row-actions" style="margin-top:8px"><label>Compare <select id="cmpA">' + options(bl.map(b => [b.id, b.name])) + '</select></label><label>with <select id="cmpB">' + options(bl.map(b => [b.id, b.name]), bl.at(-1)?.id) + '</select></label><button id="cmpGo">Compare</button></div><div id="cmpOut"></div>' : '<p class="muted">None yet. Save one from the Gantt: View, then Save baseline.</p>') +
    '</div></div><h3>Change history</h3>' + (audit.months.length ? '<div class="row-actions"><select id="auditMonth" aria-label="Month">' + options(audit.months.map(m => [m, m]), audit.month) + '</select></div>' : '') +
    (audit.entries.length ? '<table class="data"><tr><th class="l">When</th><th class="l">Who</th><th class="l">What</th></tr>' + audit.entries.map(e => '<tr><td class="l">' + fmtDate(e.at) + ' ' + e.at.slice(11, 16) + '</td><td class="l">' + esc(app.resName(e.by)) + '</td><td class="l">' + esc(e.summary) + (e.changes.length ? '<br><span class="muted">' + esc(e.changes.slice(0, 12).map(c => c.key + ' ' + c.field + ': ' + c.from + ' → ' + c.to).join('; ')) + (e.changes.length > 12 ? ' …' : '') + '</span>' : '') + '</td></tr>').join('') + '</table>' : '<p class="muted">No saves recorded yet.</p>') + '</div>';

  if (el.querySelector('#auditMonth')) el.querySelector('#auditMonth').onchange = e => { app.ui.auditMonth = e.target.value; historyView(el, app); };
  if (el.querySelector('#approvalsOnly')) el.querySelector('#approvalsOnly').onchange = e => { app.ui.approvalsOnly = e.target.checked; historyView(el, app); };
  el.querySelector('#newScenario').onclick = () => app.newScenario();
  el.querySelectorAll('[data-sc]').forEach(b => (b.onclick = async () => {
    const [what, id] = b.dataset.sc.split(':');
    try {
      if (what === 'open') return await app.openScenario(id);
      if (what === 'delete') { if ((await dialog('Delete scenario', '<p>Delete this scenario? This cannot be undone.</p>', [['cancel', 'Cancel'], ['ok', 'Delete', true]])) !== 'ok') return; app.setScenarios((await app.call('deleteScenario', { id })).scenarios); }
      else app.setScenarios((await app.call('decideScenario', { id, decision: what })).scenarios);
      historyView(el, app);
    } catch (e) { toast(e.message, 'error'); }
  }));
  el.querySelectorAll('[data-bl]').forEach(b => (b.onclick = async () => {
    const [id, on] = b.dataset.bl.split(':');
    try { app.setBaselines((await app.call('approveBaseline', { id, approved: on === '1' })).baselines); historyView(el, app); } catch (e) { toast(e.message, 'error'); }
  }));
  const go = el.querySelector('#cmpGo');
  if (go) go.onclick = async () => {
    const [a, b] = await Promise.all([el.querySelector('#cmpA').value, el.querySelector('#cmpB').value].map(id => app.call('getBaseline', { id })));
    const mb = new Map(b.rows.map(x => [x[0], x])), r = app.result(), per = app.per();
    const diff = a.rows.filter(x => mb.has(x[0]) && mb.get(x[0])[2] !== x[2]).map(x => [x, mb.get(x[0])]);
    el.querySelector('#cmpOut').innerHTML = '<p>' + diff.length + ' tasks finish on a different date.</p><table class="data"><tr><th class="l">Task</th><th>' + esc(a.baseline.name) + '</th><th>' + esc(b.baseline.name) + '</th><th>Difference</th></tr>' +
      diff.slice(0, 200).map(([x, y]) => '<tr><td class="l">' + esc(app.label(x[0]) + ' ' + (app.task(x[0])?.name ?? '')) + '</td><td>' + fmtDate(x[2]) + '</td><td>' + fmtDate(y[2]) + '</td><td>' + formatDays(r.cal.toWorkEnd(y[2]) - r.cal.toWorkEnd(x[2]), per) + '</td></tr>').join('') + '</table>';
  };
}

export const VIEWS = { network, resources, costs, risks, reports, history: historyView };
/** Earned value for the health rules, computed only for people who may see costs. */
export async function evmMetrics(app) {
  if (!app.roles().seeCosts) return {};
  const p = app.plan(), r = app.result(), dir = app.resources(), actuals = await app.actuals();
  const pr = earnedValue(p, r, { baseline: app.baseline(), costs: taskCosts(p, r, dir), actual: actualCosts(p, actuals, dir), statusDate: app.today() }).project;
  return { spi: pr.spi, cpi: pr.cpi };
}

// Portfolio page (Jira global page): every project the user can browse that belongs to the portfolio, scheduled with the same engine.
// Cross-project views: health, timeline and milestones, consolidated resources, capacity vs demand, prioritization, OKRs, scenarios.
import { call } from '../common/backend.js';
import { $, esc, options, dialog, toast } from '../common/ui.js';
import { chart, heatmap, tiles, badge } from '../common/charts.js';
import { schedule } from '../../src/scheduler/schedule.js';
import { absenceMap, resourceLoad, bucketLoad, level } from '../../src/scheduler/resources.js';
import { taskCosts } from '../../src/scheduler/cost.js';
import { planMetrics, health, DEFAULT_HEALTH_RULES } from '../../src/scheduler/quality.js';

const P = { portfolio: null, roles: {}, all: [], projects: [], org: null, tab: 'overview', ui: {} };
const today = new Date().toISOString().slice(0, 10);
const isoAdd = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const weekOf = iso => isoAdd(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));
const money = v => (v == null || !Number.isFinite(v) ? '–' : Math.round(v).toLocaleString());
const score = r => (r.probability ?? 0) * (r.impact ?? 0);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function load() {
  const [pf, org, list] = await Promise.all([call('getPortfolio'), call('getOrg'), call('listProjects', { query: '' })]);
  Object.assign(P, { portfolio: pf.portfolio, roles: pf.roles, org, all: list.projects });
  const ids = [...new Set(P.portfolio.nodes.flatMap(n => n.projects))];
  const pick = ids.length ? ids : list.projects.slice(0, 20).map(p => p.id);
  const data = [];
  for (let i = 0; i < pick.length; i += 40) data.push(...(await call('getProjectsData', { ids: pick.slice(i, i + 40) })).projects);
  const absences = absenceMap(org.resources);
  P.projects = data.map(d => {
    const info = list.projects.find(p => p.id === d.id) ?? { key: d.id, name: d.id };
    const result = schedule(d.plan, { today, absences }), baseline = d.baseline ? new Map(d.baseline.map(r => [r[0], r])) : null;
    const metrics = { ...planMetrics(d.plan, result, { today, baseline }), highRisks: d.raid.filter(r => r.kind === 'risk' && !r.done && score(r) >= 15).length };
    const cost = P.roles.seeCosts ? taskCosts(d.plan, result, org.resources).get('project') : null;
    const elapsed = Math.max(0, Math.min(1, (Date.parse(today) - Date.parse(d.plan.projectStart)) / Math.max(1, Date.parse(result.finishDate) - Date.parse(d.plan.projectStart))));
    return { ...d, ...info, result, baseline, metrics, cost, health: health(metrics, d.settings.healthRules ?? DEFAULT_HEALTH_RULES), elapsed, priority: nodeOf(d.id)?.priority ?? d.settings.priority ?? 500 };
  });
  $('who').textContent = P.projects.length + ' projects · ' + (P.roles.managePortfolio ? 'you can edit the portfolio' : 'read only');
  if (!ids.length) notice('No portfolio is set up yet, so the first projects you can see are shown. Portfolio managers organise them under Directory & access → Portfolio structure.');
  draw();
}
const notice = text => { $('notice').hidden = !text; $('notice').textContent = text ?? ''; };
const nodeOf = projectId => P.portfolio.nodes.find(n => n.projects.includes(projectId));
async function savePortfolio(next) {
  try { P.portfolio = (await call('savePortfolio', { portfolio: next })).portfolio; toast('Portfolio saved.'); draw(); } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- overview and comparison

/** Weighted score 0–10 from the portfolio's criteria. */
function weighted(projectId) {
  const c = P.portfolio.criteria, s = P.portfolio.scores[projectId] ?? {}, w = c.reduce((a, x) => a + x.weight, 0);
  if (!w) return null;
  return Math.round(c.reduce((a, x) => a + x.weight * (x.higherIsBetter ? s[x.id] ?? 0 : 10 - (s[x.id] ?? 0)), 0) / w * 10) / 10;
}
function overview(el) {
  const ps = P.projects, groups = [...P.portfolio.nodes.filter(n => n.projects.length), { id: null, name: 'Not in a program', projects: ps.filter(p => !nodeOf(p.id)).map(p => p.id) }];
  const row = p => {
    const m = p.metrics, next = p.plan.tasks.filter(t => t.milestone && !t.done).map(t => [t, p.result.byId.get(t.id)]).filter(x => x[1]).sort((a, b) => (a[1].finishDate < b[1].finishDate ? -1 : 1))[0];
    const spiLike = p.elapsed ? Math.round((m.percentComplete / 100) / p.elapsed * 100) / 100 : null;
    return '<tr><td class="l"><b>' + esc(p.key) + '</b> ' + esc(p.name) + '</td><td class="l">' + badge(p.health.status, p.health.status) + '</td><td>' + p.plan.projectStart + '</td><td>' + p.result.finishDate + '</td><td>' + (m.finishVarianceDays == null ? '–' : (m.finishVarianceDays > 0 ? '+' : '') + m.finishVarianceDays + 'd') + '</td><td>' + m.percentComplete + '%</td><td>' + (spiLike ?? '–') + '</td>' +
      '<td class="l">' + (next ? esc(next[0].name) + ' ' + next[1].finishDate : '') + '</td><td>' + m.highRisks + '</td>' + (P.roles.seeCosts ? '<td>' + money(p.settings.budget) + '</td><td>' + money(p.cost?.total) + '</td>' : '') + '<td>' + p.priority + '</td><td>' + (weighted(p.id) ?? '–') + '</td></tr>';
  };
  const reds = ps.filter(p => p.health.status === 'red').length, ambers = ps.filter(p => p.health.status === 'amber').length;
  el.innerHTML = tiles([{ label: 'Projects', value: String(ps.length) }, { label: 'Red', value: String(reds), status: reds ? 'red' : 'green', note: reds ? 'need action' : 'none' }, { label: 'Amber', value: String(ambers) },
    { label: 'Latest finish', value: ps.map(p => p.result.finishDate).sort().at(-1) ?? '–' }, ...(P.roles.seeCosts ? [{ label: 'Planned cost', value: money(ps.reduce((s, p) => s + (p.cost?.total ?? 0), 0)) }, { label: 'Budget', value: money(ps.reduce((s, p) => s + (p.settings.budget ?? 0), 0)) }] : [])]) +
    '<table class="data"><tr><th class="l">Project</th><th class="l">Health</th><th>Start</th><th>Finish</th><th>vs baseline</th><th>Done</th><th title="% complete ÷ % of time elapsed">Progress index</th><th class="l">Next milestone</th><th>High risks</th>' + (P.roles.seeCosts ? '<th>Budget</th><th>Planned cost</th>' : '') + '<th>Priority</th><th>Score</th></tr>' +
    groups.map(g => { const members = ps.filter(p => g.projects.includes(p.id)); return members.length ? '<tr class="group-row"><td class="l" colspan="13">' + esc(g.name) + (g.parent ? ' <span class="muted">in ' + esc(P.portfolio.nodes.find(n => n.id === g.parent)?.name ?? '') + '</span>' : '') + '</td></tr>' + members.map(row).join('') : ''; }).join('') + '</table>' +
    '<p class="muted">Health follows each project\'s rules (overdue work, negative slack, late milestones, high risks). Progress index below 1 means less done than time used.</p>';
}

// ---------------------------------------------------------------- timeline and milestones

function timeline(el) {
  const ps = P.projects, from = ps.map(p => p.plan.projectStart).sort()[0] ?? today, to = ps.map(p => p.result.finishDate).sort().at(-1) ?? today;
  const t0 = Date.parse(weekOf(from)), t1 = Date.parse(to) + 14 * 86400000, W = 900, L = 200, rh = 34, x = d => L + Math.round(((Date.parse(d) - t0) / (t1 - t0)) * W);
  let svg = '';
  for (let m = from.slice(0, 7) + '-01'; Date.parse(m) <= t1; m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 10)) if (Date.parse(m) >= t0) svg += '<line x1="' + x(m) + '" x2="' + x(m) + '" y1="16" y2="' + (ps.length * rh + 24) + '" stroke="#ebecf0"/><text x="' + (x(m) + 3) + '" y="12" class="axis">' + m.slice(0, 7) + '</text>';
  svg += '<line x1="' + x(today) + '" x2="' + x(today) + '" y1="16" y2="' + (ps.length * rh + 24) + '" stroke="#e2483d" stroke-dasharray="4 3"/>';
  ps.forEach((p, i) => {
    const y = 24 + i * rh, a = x(p.plan.projectStart), b = Math.max(a + 3, x(p.result.finishDate));
    svg += '<text x="6" y="' + (y + 15) + '">' + esc(p.key + ' ' + p.name).slice(0, 30) + '</text><rect x="' + a + '" y="' + (y + 6) + '" width="' + (b - a) + '" height="12" rx="3" fill="#257de0"><title>' + esc(p.name + ': ' + p.plan.projectStart + ' → ' + p.result.finishDate) + '</title></rect>';
    if (p.baseline?.size) { const bf = [...p.baseline.values()].map(r => r[2]).sort().at(-1); svg += '<rect x="' + a + '" y="' + (y + 20) + '" width="' + Math.max(2, x(bf) - a) + '" height="3" fill="#8590a2"><title>Baseline finish ' + bf + '</title></rect>'; }
    for (const t of p.plan.tasks.filter(t => t.milestone)) { const s = p.result.byId.get(t.id); if (!s) continue; const mx = x(s.finishDate); svg += '<path d="M' + mx + ',' + (y + 4) + ' l6,8 l-6,8 l-6,-8z" fill="' + (t.done ? '#0aac23' : s.ts < 0 ? '#dc3c3d' : '#44546f') + '"><title>' + esc(t.name + ' ' + s.finishDate) + '</title></path>'; }
  });
  const ms = ps.flatMap(p => p.plan.tasks.filter(t => t.milestone && !t.done).map(t => ({ p, t, s: p.result.byId.get(t.id), b: p.baseline?.get(t.id) }))).filter(x => x.s).sort((a, b) => (a.s.finishDate < b.s.finishDate ? -1 : 1));
  const cross = ps.flatMap(p => p.plan.links.filter(l => !p.plan.tasks.some(t => t.id === l.from)).map(l => ({ p, l })));
  el.innerHTML = '<div class="tl"><svg width="' + (L + W + 20) + '" height="' + (ps.length * rh + 30) + '">' + svg + '</svg></div><p class="muted">Blue: planned span · grey: baseline · diamonds: milestones (red = negative slack, green = done) · dashed red: today.</p>' +
    '<h3>Upcoming milestones across projects</h3><table class="data"><tr><th class="l">Project</th><th class="l">Milestone</th><th>Planned</th><th>Baseline</th><th>Deadline</th><th class="l">Status</th></tr>' +
    ms.slice(0, 100).map(({ p, t, s, b }) => '<tr><td class="l">' + esc(p.key) + '</td><td class="l">' + esc(t.name) + '</td><td>' + s.finishDate + '</td><td>' + (b?.[2] ?? '–') + '</td><td>' + (t.deadline ?? '') + '</td><td class="l">' + (s.ts < 0 || (t.deadline && s.finishDate > t.deadline) ? badge('red', 'at risk') : b && s.finishDate > b[2] ? badge('amber', 'slipped') : badge('green', 'on track')) + '</td></tr>').join('') + '</table>' +
    '<h3>Cross-project dependencies</h3>' + (cross.length ? '<table class="data"><tr><th class="l">Waiting project</th><th class="l">Task</th><th class="l">Waits for</th></tr>' + cross.map(({ p, l }) => '<tr><td class="l">' + esc(p.key) + '</td><td class="l">' + esc(p.plan.tasks.find(t => t.id === l.to)?.name ?? l.to) + '</td><td class="l">' + esc(P.projects.flatMap(q => q.plan.tasks).find(t => t.id === l.from)?.key ?? 'issue ' + l.from) + ' (' + l.type + ')</td></tr>').join('') + '</table>' : '<p class="muted">None.</p>');
}

// ---------------------------------------------------------------- consolidated resources

/** Demand per resource per week, summed over all projects. shortcut: capacity uses each project's calendar, the largest wins; per-person calendars come later. */
function consolidated() {
  const rows = new Map(), weeks = new Set(), dir = P.org.resources;
  for (const p of P.projects) {
    const b = bucketLoad(resourceLoad(p.plan, p.result, dir), 'week');
    b.buckets.forEach(w => weeks.add(w));
    for (const [id, r] of b.rows) {
      if (!rows.has(id)) rows.set(id, new Map());
      b.buckets.forEach((w, i) => { const cell = rows.get(id).get(w) ?? { demand: 0, capacity: 0, by: {} }; cell.demand += r.demand[i]; cell.capacity = Math.max(cell.capacity, r.capacity[i]); if (r.demand[i]) cell.by[p.key] = (cell.by[p.key] ?? 0) + r.demand[i]; rows.get(id).set(w, cell); });
    }
  }
  return { rows, weeks: [...weeks].sort() };
}
function resources(el) {
  const { rows, weeks } = consolidated(), dir = P.org.resources, bookings = P.org.bookings ?? [];
  const over = [...rows].filter(([, m]) => [...m.values()].some(c => c.demand > c.capacity + 1));
  el.innerHTML = '<div class="row-actions"><button id="pfLevel">Project-priority leveling proposal</button><span class="muted">' + (over.length ? over.length + ' people are overbooked across projects.' : 'No one is overbooked across projects.') + '</span></div>' +
    '<h3>Utilization across all projects (%)</h3>' + heatmap({ rows: dir.map(r => r.id).filter(id => rows.has(id)), cols: weeks.filter(w => w >= weekOf(today)).slice(0, 26), rowLabel: id => dir.find(r => r.id === id)?.name ?? id, colLabel: w => w.slice(5),
      cell: (id, w) => { const c = rows.get(id).get(w); if (!c) return null; const pct = c.capacity ? Math.round(c.demand / c.capacity * 100) : 0; return c.demand ? { value: c.capacity ? c.demand / c.capacity : 1, over: c.demand > c.capacity + 1, text: c.capacity ? String(pct) : 'away', title: 'Week of ' + w + ': ' + Object.entries(c.by).map(([k, m]) => k + ' ' + Math.round(m / 60) + 'h').join(', ') + ' of ' + Math.round(c.capacity / 60) + 'h' } : { value: 0, text: '', title: 'free' }; } }) +
    '<div id="pfLevelOut"></div><h3>Booking requests</h3>' + (bookings.length ? '<table class="data"><tr><th class="l">Person</th><th class="l">Project</th><th>From</th><th>To</th><th>Units</th><th class="l">Status</th><th></th></tr>' + bookings.map(b => '<tr><td class="l">' + esc(dir.find(r => r.id === b.resource)?.name ?? b.resource) + '</td><td class="l">' + esc(b.project) + '</td><td>' + b.from + '</td><td>' + b.to + '</td><td>' + b.units + '%</td><td class="l">' + esc(b.status) + '</td><td>' +
      (P.roles.manageResources && b.status === 'requested' ? '<button data-bk="' + b.id + ':approved">Approve</button><button data-bk="' + b.id + ':rejected">Reject</button>' : '') + '</td></tr>').join('') + '</table>' : '<p class="muted">No requests.</p>');
  el.querySelectorAll('[data-bk]').forEach(b => (b.onclick = async () => { const [id, decision] = b.dataset.bk.split(':'); try { P.org.bookings = (await call('decideBooking', { id, decision })).bookings; draw(); } catch (e) { toast(e.message, 'error'); } }));
  el.querySelector('#pfLevel').onclick = () => {
    // One combined plan: issue ids are unique on a site; projects keep their own links and priority.
    const first = P.projects[0];
    if (!first) return;
    const combined = { projectStart: P.projects.map(p => p.plan.projectStart).sort()[0], calendar: first.plan.calendar, links: P.projects.flatMap(p => p.plan.links), tasks: P.projects.flatMap(p => p.plan.tasks.filter(t => !t.external).map(t => ({ ...t, projectPriority: p.priority, snet: t.snet ?? (p.plan.projectStart > first.plan.projectStart ? p.plan.projectStart : undefined) }))) };
    const { delays, unresolved } = level(combined, dir, { today, absences: absenceMap(dir) }), keyOf = id => P.projects.find(p => p.plan.tasks.some(t => t.id === id));
    const moved = [...delays].filter(([, d]) => d > 0);
    el.querySelector('#pfLevelOut').innerHTML = '<h3>Proposal: who waits, by project priority</h3>' + (moved.length ? '<table class="data"><tr><th class="l">Project (priority)</th><th class="l">Task</th><th>Delay</th></tr>' + moved.map(([id, d]) => { const p = keyOf(id), t = p.plan.tasks.find(x => x.id === id); return '<tr><td class="l">' + esc(p.key) + ' (' + p.priority + ')</td><td class="l">' + esc((t.key ?? '') + ' ' + t.name) + '</td><td>' + Math.round(d / first.plan.calendar.dayMinutes * 10) / 10 + 'd</td></tr>'; }).join('') + '</table><p class="muted">To apply, open each project and level there (Resources tab): its own plan saves to its Jira issues.</p>' : '<p>No delays needed.</p>') + (unresolved.length ? '<p>' + unresolved.length + ' clashes are on fixed tasks.</p>' : '');
  };
}

// ---------------------------------------------------------------- capacity vs demand by role

function capacity(el, scenario) {
  const dir = P.org.resources, roles = [...new Set(dir.map(r => r.role).filter(Boolean))].sort(), shifts = scenario?.shifts ?? {}, excluded = new Set(scenario?.excluded ?? []);
  const months = []; for (let m = today.slice(0, 7); months.length < 18; m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 7)) months.push(m);
  const cap = Object.fromEntries(roles.map(r => [r, months.map(() => 0)])), dem = Object.fromEntries(roles.map(r => [r, months.map(() => 0)]));
  const shiftMonth = (m, weeks) => (weeks ? new Date(Date.parse(m + '-15T00:00:00Z') + weeks * 7 * 86400000).toISOString().slice(0, 7) : m);
  for (const p of P.projects) {
    if (excluded.has(p.id)) continue;
    const b = bucketLoad(resourceLoad(p.plan, p.result, dir), 'month');
    for (const [id, r] of b.rows) {
      const role = dir.find(x => x.id === id)?.role;
      if (!role) continue;
      b.buckets.forEach((m, i) => { const at = months.indexOf(shiftMonth(m, shifts[p.id])); if (at >= 0) dem[role][at] += r.demand[i]; });
    }
  }
  // shortcut: capacity is every non-generic person of the role at 21 working days × 8 h a month, less absences only in the project views; use real calendars when people have their own.
  for (const role of roles) months.forEach((m, i) => (cap[role][i] = dir.filter(r => r.role === role && !r.generic).reduce((s, r) => s + 21 * 480 * (r.units ?? 100) / 100, 0)));
  // Demand from proposed and approved new projects (not yet in Jira).
  for (const d of P.portfolio.demand) {
    if (d.status === 'rejected' || excluded.has(d.id) || !d.start) continue;
    const start = shiftMonth(d.start.slice(0, 7), shifts[d.id]);
    for (let k = 0; k < d.months; k++) { const m = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1 + k, 1)).toISOString().slice(0, 7), i = months.indexOf(m); if (i >= 0) for (const x of d.roles) if (dem[x.role]) dem[x.role][i] += x.fte * 21 * 480; }
  }
  const role = P.ui.role ?? roles[0];
  const h = v => Math.round(v / 60);
  el.innerHTML = (scenario ? '' : '<p class="muted">Capacity: people in each role (generic placeholders count as demand only). Demand: planned assignments in every project plus proposed projects on the Demand list.</p>') +
    '<div class="row-actions"><label>Role <select id="capRole">' + options(roles.map(r => [r, r]), role) + '</select></label></div>' +
    (role ? chart({ title: role + ': hours per month', labels: months, series: [{ name: 'Capacity', values: cap[role].map(h) }, { name: 'Demand', values: dem[role].map(h) }], unit: ' h' }) : '') +
    '<table class="data"><tr><th class="l">Role</th>' + months.map(m => '<th>' + m.slice(2) + '</th>').join('') + '</tr>' + roles.map(r => '<tr><td class="l">' + esc(r) + '</td>' + months.map((m, i) => { const c = cap[r][i], d = dem[r][i], pct = c ? Math.round(d / c * 100) : d ? Infinity : 0; return '<td title="' + h(d) + ' h of ' + h(c) + ' h">' + (pct > 100 ? '▲ ' : '') + (pct === Infinity ? 'no one' : pct + '%') + '</td>'; }).join('') + '</tr>').join('') + '</table>' +
    (scenario ? '' : demandEditor());
  el.querySelector('#capRole').onchange = e => { P.ui.role = e.target.value; draw(); };
  wireDemand(el);
  return { cap, dem, months, roles };
}
function demandEditor() {
  const d = P.portfolio.demand, can = P.roles.managePortfolio;
  return '<h3>Demand: proposed projects</h3><table class="data"><tr><th class="l">Name</th><th>Status</th><th>Start</th><th>Months</th><th>Value</th><th>Cost</th><th>Risk 1–5</th><th class="l">Roles (role: FTE; …)</th><th></th></tr>' +
    d.map((x, i) => '<tr data-dm="' + i + '"><td class="l"><input data-k="name" value="' + esc(x.name) + '"' + (can ? '' : ' disabled') + '></td><td><select data-k="status"' + (can ? '' : ' disabled') + '>' + options([['proposed', 'proposed'], ['approved', 'approved'], ['rejected', 'rejected']], x.status) + '</select></td><td><input type="date" data-k="start" value="' + (x.start ?? '') + '"></td><td><input type="number" data-k="months" value="' + x.months + '"></td><td><input type="number" data-k="value" value="' + x.value + '"></td><td><input type="number" data-k="cost" value="' + x.cost + '"></td><td><input type="number" data-k="risk" min="1" max="5" value="' + x.risk + '"></td><td class="l"><input data-k="roles" value="' + esc(x.roles.map(r => r.role + ': ' + r.fte).join('; ')) + '"></td><td>' + (can ? '<button data-del="' + i + '">×</button>' : '') + '</td></tr>').join('') + '</table>' +
    (can ? '<div class="row-actions" style="margin-top:8px"><button id="dmAdd">Add proposal</button><button id="dmSave" class="primary">Save demand</button></div>' : '');
}
function wireDemand(el) {
  if (!el.querySelector('#dmSave')) return;
  const read = () => [...el.querySelectorAll('tr[data-dm]')].map(tr => { const v = k => tr.querySelector('[data-k=' + k + ']').value, old = P.portfolio.demand[Number(tr.dataset.dm)];
    return { ...old, name: v('name'), status: v('status'), start: v('start') || null, months: Number(v('months')) || 1, value: Number(v('value')) || 0, cost: Number(v('cost')) || 0, risk: Number(v('risk')) || 3, roles: v('roles').split(';').map(s => s.split(':')).filter(x => x[0]?.trim()).map(([role, fte]) => ({ role: role.trim(), fte: Number(fte) || 0 })) }; });
  el.querySelector('#dmAdd').onclick = () => { P.portfolio.demand = [...read(), { id: uid(), name: 'New proposal', status: 'proposed', start: today, months: 6, value: 0, cost: 0, risk: 3, roles: [] }]; draw(); };
  el.querySelector('#dmSave').onclick = () => savePortfolio({ ...P.portfolio, demand: read() });
  el.querySelectorAll('[data-del]').forEach(b => (b.onclick = () => { P.portfolio.demand = read().filter((_, i) => i !== Number(b.dataset.del)); draw(); }));
}

// ---------------------------------------------------------------- prioritization: weighted scoring and investment ranking

function priorities(el) {
  const c = P.portfolio.criteria, can = P.roles.managePortfolio, ps = [...P.projects].sort((a, b) => (weighted(b.id) ?? 0) - (weighted(a.id) ?? 0));
  const cap = Number(P.ui.budgetCap ?? 0);
  // Investment ranking for proposals: value per cost, reduced 10% per risk step above 1; funded greedily within the cap.
  const inv = P.portfolio.demand.filter(d => d.status !== 'rejected').map(d => ({ d, index: d.cost ? Math.round((d.value / d.cost) * (1 - (d.risk - 1) * 0.1) * 100) / 100 : 0 })).sort((a, b) => b.index - a.index);
  let left = cap;
  for (const x of inv) { x.funded = cap > 0 && x.d.cost <= left; if (x.funded) left -= x.d.cost; }
  el.innerHTML = '<h3>Weighted scoring</h3><p class="muted">Each project is scored 0–10 per criterion; criteria where lower is better (like risk) count inverted.</p>' +
    '<table class="data"><tr><th class="l">Criterion</th><th>Weight</th><th>Higher is better</th></tr>' + c.map((x, i) => '<tr data-cr="' + i + '"><td class="l"><input data-k="name" value="' + esc(x.name) + '"></td><td><input type="number" data-k="weight" value="' + x.weight + '"></td><td><input type="checkbox" data-k="hib"' + (x.higherIsBetter ? ' checked' : '') + '></td></tr>').join('') + '</table>' +
    '<table class="data" style="margin-top:10px"><tr><th>Rank</th><th class="l">Project</th>' + c.map(x => '<th>' + esc(x.name) + '</th>').join('') + '<th>Score</th><th>Priority (0–1000)</th></tr>' +
    ps.map((p, i) => '<tr data-pp="' + p.id + '"><td>' + (i + 1) + '</td><td class="l">' + esc(p.key + ' ' + p.name) + '</td>' + c.map(x => '<td><input type="number" min="0" max="10" data-s="' + x.id + '" value="' + (P.portfolio.scores[p.id]?.[x.id] ?? '') + '"></td>').join('') + '<td><b>' + (weighted(p.id) ?? '–') + '</b></td><td><input type="number" min="0" max="1000" data-prio value="' + (nodeOf(p.id) ? p.priority : '') + '" placeholder="' + p.priority + '" title="Set on the project\'s program"' + (nodeOf(p.id) ? '' : ' disabled') + '></td></tr>').join('') + '</table>' +
    (can ? '<div class="row-actions" style="margin-top:8px"><button id="crAdd">Add criterion</button><button id="prSave" class="primary">Save scores</button></div>' : '') +
    '<h3>Investment prioritization (proposals)</h3><div class="row-actions"><label>Budget available <input type="number" id="cap" value="' + (cap || '') + '"></label></div>' +
    '<table class="data"><tr><th class="l">Proposal</th><th>Value</th><th>Cost</th><th>Risk</th><th>Index</th><th class="l">Decision</th></tr>' + inv.map(x => '<tr><td class="l">' + esc(x.d.name) + '</td><td>' + money(x.d.value) + '</td><td>' + money(x.d.cost) + '</td><td>' + x.d.risk + '</td><td>' + x.index + '</td><td class="l">' + (cap ? badge(x.funded ? 'green' : 'amber', x.funded ? 'fund' : 'over budget') : '') + '</td></tr>').join('') + '</table>' +
    '<p class="muted">Index = value ÷ cost, less 10% per risk step above 1. With a budget, proposals are funded in index order until it runs out.</p>';
  el.querySelector('#cap').onchange = e => { P.ui.budgetCap = e.target.value; draw(); };
  if (!can) return;
  const read = () => ({
    criteria: [...el.querySelectorAll('tr[data-cr]')].map(tr => ({ ...c[Number(tr.dataset.cr)], name: tr.querySelector('[data-k=name]').value, weight: Number(tr.querySelector('[data-k=weight]').value) || 0, higherIsBetter: tr.querySelector('[data-k=hib]').checked })),
    scores: Object.fromEntries([...el.querySelectorAll('tr[data-pp]')].map(tr => [tr.dataset.pp, Object.fromEntries([...tr.querySelectorAll('[data-s]')].filter(i => i.value !== '').map(i => [i.dataset.s, Number(i.value)]))])),
    prio: Object.fromEntries([...el.querySelectorAll('tr[data-pp]')].map(tr => [tr.dataset.pp, tr.querySelector('[data-prio]').value]).filter(x => x[1] !== ''))
  });
  el.querySelector('#crAdd').onclick = () => { const r = read(); P.portfolio = { ...P.portfolio, criteria: [...r.criteria, { id: uid(), name: 'New criterion', weight: 10, higherIsBetter: true }], scores: r.scores }; draw(); };
  el.querySelector('#prSave').onclick = () => {
    const r = read(), nodes = P.portfolio.nodes.map(n => { const v = n.projects.map(id => r.prio[id]).find(Boolean); return v ? { ...n, priority: Number(v) } : n; });
    savePortfolio({ ...P.portfolio, criteria: r.criteria, scores: r.scores, nodes });
  };
}

// ---------------------------------------------------------------- objectives (OKRs)

function objectives(el) {
  const can = P.roles.managePortfolio, o = P.portfolio.objectives;
  const pct = k => (k.target ? Math.max(0, Math.min(100, Math.round(k.current / k.target * 100))) : 0);
  el.innerHTML = o.map((x, i) => {
    const krs = x.keyResults, krPct = krs.length ? Math.round(krs.reduce((s, k) => s + pct(k), 0) / krs.length) : null, linked = P.projects.filter(p => x.projects.includes(p.id));
    const delivery = linked.length ? Math.round(linked.reduce((s, p) => s + p.metrics.percentComplete, 0) / linked.length) : null;
    return '<h3>' + esc(x.name) + '</h3>' + tiles([{ label: 'Key results', value: krPct == null ? '–' : krPct + '%' }, { label: 'Delivery of linked projects', value: delivery == null ? '–' : delivery + '%' }, ...linked.map(p => ({ label: p.key, value: p.metrics.percentComplete + '%', status: p.health.status, note: p.health.status }))]) +
      '<table class="data" data-obj="' + i + '"><tr><th class="l">Key result</th><th>Current</th><th>Target</th><th>Progress</th></tr>' + krs.map((k, j) => '<tr data-kr="' + j + '"><td class="l"><input data-k="name" value="' + esc(k.name) + '"></td><td><input type="number" data-k="current" value="' + k.current + '"></td><td><input type="number" data-k="target" value="' + k.target + '"></td><td>' + pct(k) + '%</td></tr>').join('') + '</table>' +
      '<div class="row-actions" style="margin-top:6px"><label>Projects <select multiple data-projects="' + i + '" size="3">' + P.projects.map(p => '<option value="' + p.id + '"' + (x.projects.includes(p.id) ? ' selected' : '') + '>' + esc(p.key) + '</option>').join('') + '</select></label>' + (can ? '<button data-addkr="' + i + '">Add key result</button>' : '') + '</div>';
  }).join('') + (can ? '<div class="row-actions" style="margin-top:14px"><button id="objAdd">Add objective</button><button id="objSave" class="primary">Save objectives</button></div>' : '');
  if (!can) return;
  const read = () => o.map((x, i) => ({ ...x, keyResults: [...el.querySelectorAll('[data-obj="' + i + '"] tr[data-kr]')].map(tr => ({ name: tr.querySelector('[data-k=name]').value, current: Number(tr.querySelector('[data-k=current]').value) || 0, target: Number(tr.querySelector('[data-k=target]').value) || 0 })), projects: [...el.querySelector('[data-projects="' + i + '"]').selectedOptions].map(op => op.value) }));
  el.querySelector('#objAdd').onclick = async () => { if ((await dialog('New objective', '<label>Objective <input id="objName"></label>', [['cancel', 'Cancel'], ['ok', 'Add', true]])) !== 'ok') return; P.portfolio = { ...P.portfolio, objectives: [...read(), { id: uid(), name: $('objName').value, keyResults: [], projects: [] }] }; draw(); };
  el.querySelectorAll('[data-addkr]').forEach(b => (b.onclick = () => { const r = read(); r[Number(b.dataset.addkr)].keyResults.push({ name: 'New key result', current: 0, target: 1 }); P.portfolio = { ...P.portfolio, objectives: r }; draw(); }));
  el.querySelector('#objSave').onclick = () => savePortfolio({ ...P.portfolio, objectives: read() });
}

// ---------------------------------------------------------------- portfolio scenarios

function scenarios(el) {
  const list = P.portfolio.scenarios, can = P.roles.managePortfolio, cur = list.find(s => s.id === P.ui.scenario) ?? null;
  const items = [...P.projects.map(p => ({ id: p.id, name: p.key + ' ' + p.name })), ...P.portfolio.demand.filter(d => d.status !== 'rejected').map(d => ({ id: d.id, name: 'Proposal: ' + d.name }))];
  el.innerHTML = '<p class="muted">What-if for the whole portfolio: move projects or proposals by weeks, or leave them out, and see the effect on role capacity. Nothing in Jira changes.</p>' +
    '<div class="row-actions"><select id="scPick">' + options([['', 'Choose a scenario…'], ...list.map(s => [s.id, s.name])], P.ui.scenario) + '</select>' + (can ? '<button id="scNew">New scenario</button>' : '') + '</div>' +
    (cur ? '<table class="data"><tr><th class="l">Project or proposal</th><th>Shift (weeks)</th><th>Included</th></tr>' + items.map(x => '<tr data-it="' + x.id + '"><td class="l">' + esc(x.name) + '</td><td><input type="number" data-k="shift" value="' + (cur.shifts[x.id] ?? 0) + '"></td><td><input type="checkbox" data-k="in"' + (cur.excluded.includes(x.id) ? '' : ' checked') + '></td></tr>').join('') + '</table>' +
      (can ? '<div class="row-actions" style="margin-top:8px"><button id="scSave" class="primary">Save scenario</button><button id="scDel">Delete</button></div>' : '') + '<h3>Overloaded role-months</h3><div id="scCompare"></div><div id="scCap"></div>' : '');
  el.querySelector('#scPick').onchange = e => { P.ui.scenario = e.target.value; draw(); };
  if (el.querySelector('#scNew')) el.querySelector('#scNew').onclick = async () => { if ((await dialog('New portfolio scenario', '<label>Name <input id="pscName" value="What-if"></label>', [['cancel', 'Cancel'], ['ok', 'Create', true]])) !== 'ok') return; const s = { id: uid(), name: $('pscName').value, shifts: {}, excluded: [] }; P.ui.scenario = s.id; savePortfolio({ ...P.portfolio, scenarios: [...list, s] }); };
  if (!cur) return;
  const read = () => ({ ...cur, shifts: Object.fromEntries([...el.querySelectorAll('tr[data-it]')].map(tr => [tr.dataset.it, Number(tr.querySelector('[data-k=shift]').value) || 0]).filter(x => x[1])), excluded: [...el.querySelectorAll('tr[data-it]')].filter(tr => !tr.querySelector('[data-k=in]').checked).map(tr => tr.dataset.it) });
  const over = c => c.roles.reduce((s, r) => s + c.months.filter((m, i) => c.dem[r][i] > c.cap[r][i]).length, 0);
  const base = capacity(document.createElement('div'), { shifts: {}, excluded: [] }), what = capacity(el.querySelector('#scCap'), read());
  el.querySelector('#scCompare').innerHTML = tiles([{ label: 'Today\'s portfolio', value: String(over(base)) }, { label: 'This scenario', value: String(over(what)), status: over(what) > over(base) ? 'red' : over(what) < over(base) ? 'green' : 'amber', note: over(what) > over(base) ? 'worse' : over(what) < over(base) ? 'better' : 'same' }]);
  el.querySelectorAll('tr[data-it] input').forEach(i => (i.onchange = () => { const r = read(); P.portfolio.scenarios = list.map(s => (s.id === cur.id ? r : s)); draw(); }));
  if (el.querySelector('#scSave')) el.querySelector('#scSave').onclick = () => savePortfolio({ ...P.portfolio, scenarios: list.map(s => (s.id === cur.id ? read() : s)) });
  if (el.querySelector('#scDel')) el.querySelector('#scDel').onclick = () => { P.ui.scenario = ''; savePortfolio({ ...P.portfolio, scenarios: list.filter(s => s.id !== cur.id) }); };
}

// ---------------------------------------------------------------- directory, portfolio structure, access

function admin(el) {
  const dir = P.org.resources, can = P.roles.manageResources, list = s => (s ?? []).join(', ');
  el.innerHTML = '<h3>Resource directory</h3><p class="muted">People are Jira users. Rates are visible only to resource managers and finance viewers. Skills: "SCADA:5, ICCP:4". Rates: "2026-01-01:80; 2027-01-01:90" (per hour, from a date). Absences: "2027-01-11..2027-01-15 Vacation; 2027-02-03".</p>' +
    '<table class="data"><tr><th class="l">Name</th><th class="l">Role</th><th class="l">Team</th><th>Max units %</th><th class="l">Skills</th>' + (P.roles.seeCosts ? '<th class="l">Rates</th>' : '') + '<th class="l">Absences</th><th>Billable</th><th></th></tr>' +
    dir.map((r, i) => '<tr data-r="' + i + '"><td class="l"><input data-k="name" value="' + esc(r.name) + '"' + (can ? '' : ' disabled') + '>' + (r.generic ? '<span class="muted">placeholder</span>' : '') + '</td><td><input data-k="role" value="' + esc(r.role) + '"></td><td><input data-k="team" value="' + esc(r.team ?? '') + '"></td><td><input type="number" data-k="units" value="' + r.units + '"></td>' +
      '<td><input data-k="skills" value="' + esc(r.skills.map(s => s.skill + ':' + s.level).join(', ')) + '"></td>' + (P.roles.seeCosts ? '<td><input data-k="rates" value="' + esc(r.rates.map(x => x.from + ':' + x.rate).join('; ')) + '"></td>' : '') +
      '<td><input data-k="absences" value="' + esc(r.absences.map(a => (a.to !== a.from ? a.from + '..' + a.to : a.from) + (a.reason ? ' ' + a.reason : '')).join('; ')) + '"></td><td><input type="checkbox" data-k="billable"' + (r.billable !== false ? ' checked' : '') + '></td><td>' + (can ? '<button data-rm="' + i + '">×</button>' : '') + '</td></tr>').join('') + '</table>' +
    (can ? '<div class="row-actions" style="margin-top:8px"><input id="userQ" placeholder="Find a Jira user"><button id="userAdd">Add user</button><button id="genAdd">Add placeholder (to hire)</button><button id="dirSave" class="primary">Save directory</button></div>' : '<p class="muted">Only resource managers change the directory.</p>') +
    '<h3>Portfolio structure</h3><table class="data"><tr><th class="l">Name</th><th>Kind</th><th class="l">Part of</th><th>Priority</th><th class="l">Projects</th></tr>' + P.portfolio.nodes.map((n, i) => '<tr data-n="' + i + '"><td class="l"><input data-k="name" value="' + esc(n.name) + '"></td><td><select data-k="kind">' + options([['portfolio', 'portfolio'], ['program', 'program']], n.kind) + '</select></td><td><select data-k="parent">' + options([['', '—'], ...P.portfolio.nodes.filter(x => x.id !== n.id).map(x => [x.id, x.name])], n.parent ?? '') + '</select></td><td><input type="number" data-k="priority" value="' + n.priority + '"></td>' +
      '<td class="l"><select multiple size="3" data-k="projects">' + P.all.map(p => '<option value="' + p.id + '"' + (n.projects.includes(p.id) ? ' selected' : '') + '>' + esc(p.key + ' ' + p.name) + '</option>').join('') + '</select></td></tr>').join('') + '</table>' +
    (P.roles.managePortfolio ? '<div class="row-actions" style="margin-top:8px"><button id="nodeAdd">Add portfolio or program</button><button id="nodesSave" class="primary">Save structure</button></div>' : '') +
    (P.org.settings ? '<h3>Access (Jira administrators)</h3><p class="muted">Account ids, comma separated. Jira admins always have every right.</p><label>Resource managers <input id="acMgr" style="width:100%" value="' + esc(list(P.org.settings.managers)) + '"></label><label>Finance viewers (see rates and costs) <input id="acFin" style="width:100%" value="' + esc(list(P.org.settings.finance)) + '"></label><label>Portfolio managers <input id="acPf" style="width:100%" value="' + esc(list(P.org.settings.portfolio)) + '"></label><div class="row-actions" style="margin-top:8px"><button id="acSave" class="primary">Save access</button></div>' : '');

  const readDir = () => [...el.querySelectorAll('tr[data-r]')].map(tr => {
    const r = dir[Number(tr.dataset.r)], v = k => tr.querySelector('[data-k=' + k + ']')?.value ?? '';
    return { ...r, name: v('name'), role: v('role'), team: v('team'), units: Number(v('units')) || 0, billable: tr.querySelector('[data-k=billable]').checked,
      skills: v('skills').split(',').map(s => s.split(':')).filter(x => x[0]?.trim()).map(([skill, level]) => ({ skill: skill.trim(), level: Math.max(1, Math.min(5, Number(level) || 3)) })),
      rates: P.roles.seeCosts ? v('rates').split(';').map(s => s.split(':')).filter(x => x[0]?.trim()).map(([from, rate]) => ({ from: from.trim(), rate: Number(rate) || 0 })) : r.rates,
      absences: v('absences').split(';').map(s => s.trim()).filter(Boolean).map(s => { const [range, ...why] = s.split(' '), [from, to] = range.split('..'); return { from, to: to ?? from, reason: why.join(' ') }; }) };
  });
  const saveDir = async list2 => { try { const r = await call('saveResources', { resources: list2 }); P.org.resources = r.resources; toast('Directory saved.'); draw(); } catch (e) { toast(e.message, 'error'); } };
  if (el.querySelector('#dirSave')) {
    el.querySelector('#dirSave').onclick = () => saveDir(readDir());
    el.querySelectorAll('[data-rm]').forEach(b => (b.onclick = () => { P.org.resources = readDir().filter((_, i) => i !== Number(b.dataset.rm)); draw(); }));
    el.querySelector('#genAdd').onclick = () => { P.org.resources = [...readDir(), { id: 'g:' + uid(), name: 'New placeholder', generic: true, role: '', team: '', units: 100, skills: [], rates: [], absences: [], billable: true }]; draw(); };
    el.querySelector('#userAdd').onclick = async () => {
      const { users } = await call('searchUsers', { query: $('userQ').value });
      const fresh = users.filter(u => !dir.some(r => r.id === u.accountId));
      if (!fresh.length) return toast('No new Jira user matches.');
      const c = await dialog('Add a Jira user', '<label>User <select id="userPick">' + options(fresh.map(u => [u.accountId, u.name])) + '</select></label>', [['cancel', 'Cancel'], ['ok', 'Add', true]]);
      if (c !== 'ok') return;
      const u = fresh.find(x => x.accountId === $('userPick').value);
      P.org.resources = [...readDir(), { id: u.accountId, accountId: u.accountId, name: u.name, generic: false, role: '', team: '', units: 100, skills: [], rates: [], absences: [], billable: true }]; draw();
    };
  }
  const readNodes = () => [...el.querySelectorAll('tr[data-n]')].map(tr => { const n = P.portfolio.nodes[Number(tr.dataset.n)], v = k => tr.querySelector('[data-k=' + k + ']'); return { ...n, name: v('name').value, kind: v('kind').value, parent: v('parent').value || null, priority: Number(v('priority').value) || 0, projects: [...v('projects').selectedOptions].map(o => o.value) }; });
  if (el.querySelector('#nodeAdd')) {
    el.querySelector('#nodeAdd').onclick = () => { P.portfolio = { ...P.portfolio, nodes: [...readNodes(), { id: uid(), name: 'New program', kind: 'program', parent: null, projects: [], priority: 500 }] }; draw(); };
    el.querySelector('#nodesSave').onclick = async () => { await savePortfolio({ ...P.portfolio, nodes: readNodes() }); load().catch(e => notice(e.message)); };
  }
  if (el.querySelector('#acSave')) el.querySelector('#acSave').onclick = async () => {
    const ids = id => $(id).value.split(',').map(s => s.trim()).filter(Boolean);
    try { P.org.settings = (await call('saveOrgSettings', { settings: { managers: ids('acMgr'), finance: ids('acFin'), portfolio: ids('acPf') } })).settings; toast('Access saved.'); } catch (e) { toast(e.message, 'error'); }
  };
}

const VIEWS = { overview, timeline, resources, capacity: el => capacity(el), priorities, objectives, scenarios, admin };
function draw() {
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('active', b.dataset.tab === P.tab);
  try { VIEWS[P.tab]($('view')); } catch (e) { $('view').innerHTML = '<p class="notice">' + esc(e.message) + '</p>'; console.error(e); }
}
$('tabs').onclick = e => { const b = e.target.closest('button[data-tab]'); if (b) { P.tab = b.dataset.tab; draw(); } };
load().catch(e => { notice(e.message); $('view').innerHTML = ''; });

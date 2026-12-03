// Portfolio page (Jira global page): every project the user can browse that belongs to the portfolio, scheduled with the same engine.
// Cross-project views: health, timeline and milestones, consolidated resources, capacity vs demand, prioritization, OKRs, scenarios.
import { call, openPage, plannerLocation } from '../common/backend.js';
import { decideBooking, bookingActions } from '../common/bookings.js';
import { $, esc, options, dialog, toast, fmtDate, markTab, isoOf } from '../common/ui.js';
import { chart, heatmap, tiles, badge, meter, STATUS } from '../common/charts.js';
import { schedule } from '../../src/scheduler/schedule.js';
import { absenceMap, resourceLoad, bucketLoad, level, publishedLoad } from '../../src/scheduler/resources.js';
import { taskCosts } from '../../src/scheduler/cost.js';
import { planMetrics, health, DEFAULT_HEALTH_RULES } from '../../src/scheduler/quality.js';
import { isoAdd, DAY_MS } from '../../src/scheduler/calendar.js';

const P = { portfolio: null, roles: {}, all: [], projects: [], org: null, tab: 'overview', ui: {} };
const today = isoOf(new Date());
const weekOf = iso => isoAdd(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));
const money = v => (v == null || !Number.isFinite(v) ? '–' : Math.round(v).toLocaleString());
const score = r => (r.probability ?? 0) * (r.impact ?? 0);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const val = id => $(id).value;
const SAVE = [['cancel', 'Cancel'], ['ok', 'Save', true]];
/** A checkbox list for a dialog, and the values ticked in it. */
const checks = (legend, name, items, on) => '<fieldset class="checks"><legend>' + legend + '</legend>' + items.map(([v, label]) => '<label class="check"><input type="checkbox" name="' + name + '" value="' + esc(v) + '"' + (on.includes(v) ? ' checked' : '') + '> ' + esc(label) + '</label>').join('') + '</fieldset>';
const ticked = name => [...$('dialog').querySelectorAll('input[name=' + name + ']:checked')].map(i => i.value);
const confirmRemove = async what => (await dialog('Remove', '<p>Remove ' + esc(what) + '? This cannot be undone.</p>', [['cancel', 'Cancel'], ['ok', 'Remove', true]])) === 'ok';

async function load() {
  const [pf, org, list] = await Promise.all([call('getPortfolio'), call('getOrg'), call('listProjects', { query: '' })]);
  Object.assign(P, { portfolio: pf.portfolio, roles: pf.roles, org, all: list.projects });
  $('enablePlan').hidden = !P.roles.managePortfolio || !P.all.length;
  const ids = [...new Set(P.portfolio.nodes.flatMap(n => n.projects))];
  const pick = ids.length ? ids : list.projects.slice(0, 20).map(p => p.id);
  // One project per call (each reads its whole plan, and a big one can fill a call's time), the calls side by side; results stay in order.
  // A project that fails is listed as unavailable; the others still show.
  const got = await Promise.allSettled(pick.map(id => call('getProjectsData', { ids: [id] })));
  const data = got.flatMap(r => r.value?.projects ?? []), failed = pick.filter((_, i) => got[i].status === 'rejected').map(id => list.projects.find(p => p.id === id)?.key ?? id);
  const absences = absenceMap(org.resources);
  P.projects = data.map(d => {
    const info = list.projects.find(p => p.id === d.id) ?? { key: d.id, name: d.id };
    const result = schedule(d.plan, { today, absences }), baseline = d.baseline ? new Map(d.baseline.map(r => [r[0], r])) : null;
    const metrics = { ...planMetrics(d.plan, result, { today, baseline }), highRisks: d.raid.filter(r => r.kind === 'risk' && !r.done && score(r) >= 15).length };
    const cost = P.roles.seeCosts ? taskCosts(d.plan, result, org.resources).get('project') : null;
    const elapsed = Math.max(0, Math.min(1, (Date.parse(today) - Date.parse(d.plan.projectStart)) / Math.max(1, Date.parse(result.finishDate) - Date.parse(d.plan.projectStart))));
    return { ...d, ...info, result, baseline, metrics, cost, health: health(metrics, d.settings.healthRules ?? DEFAULT_HEALTH_RULES), elapsed, priority: nodeOf(d.id)?.priority ?? d.settings.priority ?? 500 };
  });
  drawTabs();
  $('who').textContent = P.projects.length + ' projects · ' + (P.roles.managePortfolio ? 'you can edit the portfolio' : 'read only');
  notice([failed.length ? 'Unavailable right now (try again later): ' + failed.join(', ') + '.' : '', ids.length ? '' : 'No portfolio is set up yet, so the first projects you can see are shown. Portfolio managers organise them under Directory & access → Portfolio structure.'].filter(Boolean).join(' ') || null);
  draw();
}
/** A project name that opens its plan (clicks are handled once, on the view). */
const planLink = (key, html) => '<button class="link" data-plan="' + esc(key) + '" title="Open the project plan">' + html + '</button>';
$('view').addEventListener('click', e => { const b = e.target.closest('[data-plan]'); if (b) openPage('pm-planner', b.dataset.plan).catch(err => toast(err.message, 'error')); });
$('enablePlan').onclick = async () => {
  const known = new Set(P.projects.filter(p => p.settings.showPage).map(p => p.id));
  const projects = P.all.filter(p => !known.has(p.id));
  if (!projects.length) return toast('Project plans are enabled for these projects.');
  const control = '<label>Jira project <select id="enableProject">' + options(projects.map(p => [p.id, p.key + ' · ' + p.name])) + '</select></label>';
  if ((await dialog('Enable project plan', '<p>Add the Project plan tab to a Jira project.</p>' + control, [['cancel', 'Cancel'], ['enable', 'Enable plan', true]])) !== 'enable') return;
  const p = projects.find(p => p.id === $('enableProject').value);
  if (!p) return;
  $('enablePlan').disabled = true;
  try {
    await call('enableProjectPlan', { projectId: p.id });
    if (P.projects.some(x => x.id === p.id)) P.projects.find(x => x.id === p.id).settings.showPage = true;
    if ((await dialog('Project plan enabled', '<p>' + esc(p.name) + ' now has a Project plan tab in Jira.</p>', [['close', 'Done'], ['open', 'Open project plan', true]])) === 'open') await openPage('pm-planner', p.key);
  } catch (e) { toast(e.message, 'error'); }
  finally { $('enablePlan').disabled = false; }
};
const notice = text => { $('notice').hidden = !text; $('notice').textContent = text ?? ''; };
const nodeOf = projectId => P.portfolio.nodes.find(n => n.projects.includes(projectId));
async function savePortfolio(next) {
  try { const r = await call('savePortfolio', { portfolio: next }); P.portfolio = r.portfolio; toast(r.warning ?? 'Portfolio saved.', r.warning ? 'error' : 'info'); draw(); } catch (e) { toast(e.message, 'error'); }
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
    return '<tr><td class="l">' + planLink(p.key, '<b>' + esc(p.key) + '</b> ' + esc(p.name)) + '</td><td class="l">' + badge(p.health.status, p.health.status) + '</td><td>' + fmtDate(p.plan.projectStart) + '</td><td>' + fmtDate(p.result.finishDate) + '</td><td>' + (m.finishVarianceDays == null ? '–' : (m.finishVarianceDays > 0 ? '+' : '') + m.finishVarianceDays + 'd') + '</td><td>' + meter(m.percentComplete) + m.percentComplete + '%</td><td>' + (spiLike ?? '–') + '</td>' +
      '<td class="l">' + (next ? esc(next[0].name) + ' <span class="muted">' + fmtDate(next[1].finishDate) + '</span>' : '') + '</td><td>' + m.highRisks + '</td>' + (P.roles.seeCosts ? '<td>' + money(p.settings.budget) + '</td><td>' + money(p.cost?.total) + '</td>' : '') + '<td>' + p.priority + '</td><td>' + (weighted(p.id) ?? '–') + '</td></tr>';
  };
  const reds = ps.filter(p => p.health.status === 'red').length, ambers = ps.filter(p => p.health.status === 'amber').length;
  el.innerHTML = tiles([{ label: 'Projects', value: String(ps.length) }, { label: 'Red', value: String(reds), ...(reds ? { status: 'red', note: 'need action' } : {}) }, { label: 'Amber', value: String(ambers), ...(ambers ? { status: 'amber', note: 'watch' } : {}) },
    { label: 'Latest finish', value: fmtDate(ps.map(p => p.result.finishDate).sort().at(-1)) || '–' }, ...(P.roles.seeCosts ? [{ label: 'Planned cost', value: money(ps.reduce((s, p) => s + (p.cost?.total ?? 0), 0)) }, { label: 'Budget', value: money(ps.reduce((s, p) => s + (p.settings.budget ?? 0), 0)) }] : [])]) +
    roadmap() +
    '<table class="data"><tr><th class="l">Project</th><th class="l">Health</th><th>Start</th><th>Finish</th><th>vs baseline</th><th>Done</th><th title="% complete ÷ % of time elapsed">Progress index</th><th class="l">Next milestone</th><th>High risks</th>' + (P.roles.seeCosts ? '<th>Budget</th><th>Planned cost</th>' : '') + '<th>Priority</th><th>Score</th></tr>' +
    groups.map(g => { const members = ps.filter(p => g.projects.includes(p.id)); return members.length ? '<tr class="group-row"><td class="l" colspan="13">' + esc(g.name) + (g.parent ? ' <span class="muted">in ' + esc(P.portfolio.nodes.find(n => n.id === g.parent)?.name ?? '') + '</span>' : '') + '</td></tr>' + members.map(row).join('') : ''; }).join('') + '</table>' +
    '<p class="muted">Health follows each project\'s rules (overdue work, negative slack, late milestones, high risks). Progress index below 1 means less done than time used. ' +
    (P.roles.seeCosts ? 'Labor cost is planned hours × the rates in the resource directory: people without a rate there count no labor cost.' : 'Budget and cost are shown to finance viewers, resource managers and Jira admins; a Jira admin adds people under Resource directory → Access.') + '</p>';
}

// ---------------------------------------------------------------- timeline and milestones

/** Roadmap: one bar per project with its milestones, on the Overview and the Timeline tab. The SVG scales to the page width. */
function roadmap() {
  const ps = P.projects, from = ps.map(p => p.plan.projectStart).sort()[0] ?? today, to = ps.map(p => p.result.finishDate).sort().at(-1) ?? today;
  const t0 = Date.parse(weekOf(from)), t1 = Date.parse(to) + 14 * DAY_MS, W = 900, L = 200, rh = 40, x = d => L + Math.round(((Date.parse(d) - t0) / (t1 - t0)) * W);
  let svg = '';
  for (let m = from.slice(0, 7) + '-01'; Date.parse(m) <= t1; m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 10)) if (Date.parse(m) >= t0) svg += '<line x1="' + x(m) + '" x2="' + x(m) + '" y1="16" y2="' + (ps.length * rh + 24) + '" stroke="#e6ebe8"/><text x="' + (x(m) + 3) + '" y="12" class="axis">' + new Date(m).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' }) + '</text>';
  svg += '<line x1="' + x(today) + '" x2="' + x(today) + '" y1="16" y2="' + (ps.length * rh + 24) + '" stroke="#125c4b" stroke-width="2" opacity=".55"><title>Today</title></line>';
  ps.forEach((p, i) => {
    const y = 24 + i * rh, a = x(p.plan.projectStart), b = Math.max(a + 3, x(p.result.finishDate));
    svg += '<circle cx="10" cy="' + (y + 14) + '" r="4" fill="' + STATUS[p.health.status] + '"><title>Health: ' + p.health.status + '</title></circle><text x="20" y="' + (y + 18) + '"><tspan font-weight="600">' + esc(p.key) + '</tspan> ' + esc(p.name.slice(0, 24)) + '</text>' +
      '<rect x="' + a + '" y="' + (y + 6) + '" width="' + (b - a) + '" height="16" rx="3" fill="#86a3c0"><title>' + esc(p.name + ': ' + fmtDate(p.plan.projectStart) + ' → ' + fmtDate(p.result.finishDate)) + '</title></rect>';
    if (p.baseline?.size) { const bf = [...p.baseline.values()].map(r => r[2]).sort().at(-1); svg += '<rect x="' + a + '" y="' + (y + 25) + '" width="' + Math.max(2, x(bf) - a) + '" height="3" fill="#84948d"><title>Baseline finish ' + fmtDate(bf) + '</title></rect>'; }
    for (const t of p.plan.tasks.filter(t => t.milestone)) { const s = p.result.byId.get(t.id); if (!s) continue; const mx = x(s.finishDate); svg += '<path d="M' + mx + ',' + (y + 3) + ' l7,11 l-7,11 l-7,-11z" fill="' + (t.done ? '#0aac23' : s.ts < 0 ? '#dc3c3d' : '#3f524b') + '" stroke="#fff"><title>' + esc(t.name + ' ' + fmtDate(s.finishDate)) + '</title></path>'; }
  });
  return '<div class="tl"><svg viewBox="0 0 ' + (L + W + 20) + ' ' + (ps.length * rh + 30) + '" role="img" aria-label="Roadmap of all projects">' + svg + '</svg></div><p class="muted">Dot: health · slate: planned span · grey: baseline · diamonds: milestones (red = negative slack, green = done) · teal line: today.</p>';
}
function timeline(el) {
  const ps = P.projects;
  const ms = ps.flatMap(p => p.plan.tasks.filter(t => t.milestone && !t.done).map(t => ({ p, t, s: p.result.byId.get(t.id), b: p.baseline?.get(t.id) }))).filter(x => x.s).sort((a, b) => (a.s.finishDate < b.s.finishDate ? -1 : 1));
  const cross = ps.flatMap(p => (p.external ?? []).map(l => ({ p, l })));
  el.innerHTML = roadmap() + '<div class="panel-grid"><div><h3>Upcoming milestones across projects</h3>' + (ms.length ? '<table class="data"><tr><th class="l">Project</th><th class="l">Milestone</th><th>Planned</th><th>Baseline</th><th>Deadline</th><th class="l">Status</th></tr>' +
    ms.slice(0, 100).map(({ p, t, s, b }) => '<tr><td class="l">' + planLink(p.key, esc(p.key)) + '</td><td class="l">' + esc(t.name) + '</td><td>' + fmtDate(s.finishDate) + '</td><td>' + (fmtDate(b?.[2]) || '–') + '</td><td>' + fmtDate(t.deadline) + '</td><td class="l">' + (s.ts < 0 || (t.deadline && s.finishDate > t.deadline) ? badge('red', 'at risk') : b && s.finishDate > b[2] ? badge('amber', 'slipped') : badge('green', 'on track')) + '</td></tr>').join('') + '</table>' : '<p class="muted">No open milestones.</p>') +
    '</div><div><h3>Cross-project dependencies</h3>' + (cross.length ? '<table class="data"><tr><th class="l">Waiting project</th><th class="l">Task</th><th class="l">Waits for</th></tr>' + cross.map(({ p, l }) => '<tr><td class="l">' + planLink(p.key, esc(p.key)) + '</td><td class="l">' + esc(p.plan.tasks.find(t => t.id === l.to)?.name ?? l.to) + '</td><td class="l">' + esc(P.projects.flatMap(q => q.plan.tasks).find(t => t.id === l.from)?.key ?? 'issue ' + l.from) + ' (' + l.type + ')</td></tr>').join('') + '</table>' : '<p class="muted">None.</p>') + '</div></div>';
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
    '<div class="panel-grid"><div><h3>Booking requests</h3><p class="muted">Projects ask for a share of someone\'s time; resource managers decide. Approving warns when other projects already take too much of the person.</p>' + (bookings.length ? '<table class="data"><tr><th class="l">Person</th><th class="l">Project</th><th>From</th><th>To</th><th>Units</th><th class="l">Status</th><th></th></tr>' + [...bookings].sort((a, b) => (b.status === 'requested') - (a.status === 'requested')).map(b => '<tr><td class="l">' + esc(dir.find(r => r.id === b.resource)?.name ?? b.resource) + '</td><td class="l">' + planLink(b.project, esc(b.project)) + '</td><td>' + fmtDate(b.from) + '</td><td>' + fmtDate(b.to) + '</td><td>' + b.units + '%</td><td class="l">' + esc(b.status) + '</td><td>' +
      bookingActions(b, { manage: P.roles.manageResources, me: P.org.me }) + '</td></tr>').join('') + '</table>' : '<p class="muted">No requests.</p>') + '</div><div id="pfLevelOut"></div></div>';
  el.querySelectorAll('[data-bk]').forEach(btn => (btn.onclick = async () => {
    const [id, decision] = btn.dataset.bk.split(':'), b = bookings.find(x => x.id === id), p = P.projects.find(x => x.key === b.project) ?? P.projects[0];
    const loads = P.projects.map(x => ({ key: x.key, runs: publishedLoad(x.plan, x.result, today) }));
    try { const next = await decideBooking(b, decision, { cal: p.result.cal, loads, bookings, person: dir.find(r => r.id === b.resource) }); if (next) { P.org.bookings = next; drawTabs(); draw(); } } catch (e) { toast(e.message, 'error'); }
  }));
  el.querySelector('#pfLevel').onclick = () => {
    // One combined plan: issue ids are unique on a site; projects keep their own links and priority.
    const first = P.projects[0];
    if (!first) return;
    const combined = { projectStart: P.projects.map(p => p.plan.projectStart).sort()[0], calendar: first.plan.calendar, links: P.projects.flatMap(p => p.plan.links), tasks: P.projects.flatMap(p => p.plan.tasks.filter(t => !t.external).map(t => ({ ...t, projectPriority: p.priority, snet: t.snet ?? (p.plan.projectStart > first.plan.projectStart ? p.plan.projectStart : undefined) }))) };
    const { delays, unresolved } = level(combined, dir, { today, absences: absenceMap(dir) }), keyOf = id => P.projects.find(p => p.plan.tasks.some(t => t.id === id));
    const moved = [...delays].filter(([, d]) => d > 0);
    el.querySelector('#pfLevelOut').innerHTML = '<h3>Proposal: who waits, by project priority</h3>' + (moved.length ? '<table class="data"><tr><th class="l">Project (priority)</th><th class="l">Task</th><th>Delay</th></tr>' + moved.map(([id, d]) => { const p = keyOf(id), t = p.plan.tasks.find(x => x.id === id); return '<tr><td class="l">' + planLink(p.key, esc(p.key)) + ' (' + p.priority + ')</td><td class="l">' + esc((t.key ?? '') + ' ' + t.name) + '</td><td>' + Math.round(d / first.plan.calendar.dayMinutes * 10) / 10 + 'd</td></tr>'; }).join('') + '</table><p class="muted">To apply, open each project\'s plan (click its key) and level there on its Resources tab: each plan saves to its own Jira issues.</p>' : '<p>No delays needed.</p>') + (unresolved.length ? '<p>' + unresolved.length + ' clashes are on fixed tasks.</p>' : '');
  };
}

// ---------------------------------------------------------------- capacity vs demand by role

function capacity(el, scenario) {
  const dir = P.org.resources, roles = [...new Set(dir.map(r => r.role).filter(Boolean))].sort(), shifts = scenario?.shifts ?? {}, excluded = new Set(scenario?.excluded ?? []);
  const months = []; for (let m = today.slice(0, 7); months.length < 18; m = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 1)).toISOString().slice(0, 7)) months.push(m);
  const cap = Object.fromEntries(roles.map(r => [r, months.map(() => 0)])), dem = Object.fromEntries(roles.map(r => [r, months.map(() => 0)]));
  const shiftMonth = (m, weeks) => (weeks ? new Date(Date.parse(m + '-15T00:00:00Z') + weeks * 7 * DAY_MS).toISOString().slice(0, 7) : m);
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
  const heat = heatmap({ rows: roles, cols: months, colLabel: m => m.slice(2), cell: (r, m) => { const i = months.indexOf(m), c = cap[r][i], d = dem[r][i]; return { value: c ? d / c : d ? 1 : 0, over: d > c, text: !d ? '' : c ? String(Math.round(d / c * 100)) : 'no one', title: m + ': ' + h(d) + ' h of ' + h(c) + ' h' }; } });
  el.innerHTML = (scenario ? '' : '<p class="muted">Capacity: people in each role (generic placeholders count as demand only). Demand: planned assignments in every project plus proposed projects on the Demand list.</p>') +
    '<h3>Demand as % of capacity, by role and month</h3>' + heat +
    '<div class="panel-grid"><div><h3>Hours per month for one role</h3><div class="row-actions"><label>Role <select id="capRole">' + options(roles.map(r => [r, r]), role) + '</select></label></div>' +
    (role ? chart({ title: role + ': hours per month', labels: months, series: [{ name: 'Capacity', values: cap[role].map(h) }, { name: 'Demand', values: dem[role].map(h) }], unit: ' h' }) : '<p class="muted">Give people a role in the directory to see capacity.</p>') + '</div>' +
    (scenario ? '' : '<div>' + demandEditor() + '</div>') + '</div>';
  el.querySelector('#capRole').onchange = e => { P.ui.role = e.target.value; draw(); };
  if (!scenario) wireDemand(el);
  return { cap, dem, months, roles };
}
function demandEditor() {
  const d = P.portfolio.demand, can = P.roles.managePortfolio;
  return '<h3>Demand: proposed projects</h3>' + (d.length ? '<table class="data"><tr><th class="l">Name</th><th class="l">Status</th><th>Start</th><th>Months</th><th>Value</th><th>Cost</th><th>Risk</th><th class="l">Roles (FTE)</th>' + (can ? '<th></th>' : '') + '</tr>' +
    d.map((x, i) => '<tr><td class="l">' + esc(x.name) + '</td><td class="l">' + esc(x.status) + '</td><td>' + fmtDate(x.start) + '</td><td>' + x.months + '</td><td>' + money(x.value) + '</td><td>' + money(x.cost) + '</td><td>' + x.risk + '</td><td class="l">' + esc(x.roles.map(r => r.role + ' ' + r.fte).join(', ')) + '</td>' +
      (can ? '<td><button class="link" data-dm="' + i + '">Edit</button> <button class="link" data-rm="' + i + '">Remove</button></td>' : '') + '</tr>').join('') + '</table>' : '<p class="muted">No proposals yet.</p>') +
    (can ? '<div class="row-actions"><button id="dmAdd">Add proposal</button></div>' : '');
}
function wireDemand(el) {
  const d = P.portfolio.demand;
  const edit = async i => {
    const x = d[i] ?? { id: uid(), name: '', status: 'proposed', start: today, months: 6, value: 0, cost: 0, risk: 3, roles: [] };
    const c = await dialog(d[i] ? x.name : 'New proposal', '<label>Name <input id="dmName" value="' + esc(x.name) + '"></label><label>Status <select id="dmStatus">' + options([['proposed', 'proposed'], ['approved', 'approved'], ['rejected', 'rejected']], x.status) + '</select></label>' +
      '<label>Start <input type="date" id="dmStart" value="' + (x.start ?? '') + '"></label><label>Months <input type="number" id="dmMonths" min="1" value="' + x.months + '"></label><label>Value <input type="number" id="dmValue" min="0" value="' + x.value + '"></label><label>Cost <input type="number" id="dmCost" min="0" value="' + x.cost + '"></label>' +
      '<label>Risk (1–5) <input type="number" id="dmRisk" min="1" max="5" value="' + x.risk + '"></label><label>Roles <input id="dmRoles" value="' + esc(x.roles.map(r => r.role + ': ' + r.fte).join('; ')) + '"><small>Role and full-time people needed: SCADA engineer: 1; Network engineer: 0.5</small></label>', SAVE);
    if (c !== 'ok') return;
    const next = { ...x, name: val('dmName').trim(), status: val('dmStatus'), start: val('dmStart') || null, months: Number(val('dmMonths')) || 1, value: Number(val('dmValue')) || 0, cost: Number(val('dmCost')) || 0, risk: Number(val('dmRisk')) || 3, roles: val('dmRoles').split(';').map(s => s.split(':')).filter(r => r[0]?.trim()).map(([role, fte]) => ({ role: role.trim(), fte: Number(fte) || 0 })) };
    if (!next.name) return toast('Name the proposal.', 'error');
    savePortfolio({ ...P.portfolio, demand: d[i] ? d.map((y, j) => (j === i ? next : y)) : [...d, next] });
  };
  if (el.querySelector('#dmAdd')) el.querySelector('#dmAdd').onclick = () => edit(-1);
  el.querySelectorAll('[data-dm]').forEach(b => (b.onclick = () => edit(Number(b.dataset.dm))));
  el.querySelectorAll('[data-rm]').forEach(b => (b.onclick = async () => { const i = Number(b.dataset.rm); if (await confirmRemove('the proposal "' + d[i].name + '"')) savePortfolio({ ...P.portfolio, demand: d.filter((_, j) => j !== i) }); }));
}

// ---------------------------------------------------------------- prioritization: weighted scoring and investment ranking

function priorities(el) {
  const c = P.portfolio.criteria, can = P.roles.managePortfolio, ps = [...P.projects].sort((a, b) => (weighted(b.id) ?? 0) - (weighted(a.id) ?? 0));
  const cap = Number(P.ui.budgetCap ?? 0);
  // Investment ranking for proposals: value per cost, reduced 10% per risk step above 1; funded greedily within the cap.
  const inv = P.portfolio.demand.filter(d => d.status !== 'rejected').map(d => ({ d, index: d.cost ? Math.round((d.value / d.cost) * (1 - (d.risk - 1) * 0.1) * 100) / 100 : 0 })).sort((a, b) => b.index - a.index);
  let left = cap;
  for (const x of inv) { x.funded = cap > 0 && x.d.cost <= left; if (x.funded) left -= x.d.cost; }
  el.innerHTML = '<div class="panel-grid"><div><h3>Weighted scoring</h3><p class="muted">Each project is scored 0–10 per criterion; criteria where lower is better (like risk) count inverted.</p>' +
    '<table class="data"><tr><th class="l">Criterion</th><th>Weight</th><th>Higher is better</th></tr>' + c.map((x, i) => '<tr data-cr="' + i + '"><td class="l"><input data-k="name" aria-label="Criterion" value="' + esc(x.name) + '"></td><td><input type="number" data-k="weight" aria-label="Weight" value="' + x.weight + '"></td><td><input type="checkbox" data-k="hib" aria-label="Higher is better"' + (x.higherIsBetter ? ' checked' : '') + '></td></tr>').join('') + '</table>' +
    '<table class="data"><tr><th>Rank</th><th class="l">Project</th>' + c.map(x => '<th>' + esc(x.name) + '</th>').join('') + '<th>Score</th><th>Priority (0–1000)</th></tr>' +
    ps.map((p, i) => '<tr data-pp="' + p.id + '"><td>' + (i + 1) + '</td><td class="l">' + esc(p.key + ' ' + p.name) + '</td>' + c.map(x => '<td><input type="number" min="0" max="10" data-s="' + esc(x.id) + '" aria-label="' + esc(x.name) + '" value="' + (P.portfolio.scores[p.id]?.[x.id] ?? '') + '"></td>').join('') + '<td><b>' + (weighted(p.id) ?? '–') + '</b></td><td><input type="number" min="0" max="1000" data-prio aria-label="Priority" value="' + (nodeOf(p.id) ? p.priority : '') + '" placeholder="' + p.priority + '" title="Set on the project\'s program"' + (nodeOf(p.id) ? '' : ' disabled') + '></td></tr>').join('') + '</table>' +
    (can ? '<div class="row-actions"><button id="crAdd">Add criterion</button><button id="prSave" class="primary">Save scores</button></div>' : '') +
    '</div><div><h3>Investment prioritization (proposals)</h3><div class="row-actions"><label>Budget available <input type="number" id="cap" value="' + (cap || '') + '"></label></div>' +
    '<table class="data"><tr><th class="l">Proposal</th><th>Value</th><th>Cost</th><th>Risk</th><th>Index</th><th class="l">Decision</th></tr>' + inv.map(x => '<tr><td class="l">' + esc(x.d.name) + '</td><td>' + money(x.d.value) + '</td><td>' + money(x.d.cost) + '</td><td>' + x.d.risk + '</td><td>' + x.index + '</td><td class="l">' + (cap ? badge(x.funded ? 'green' : 'amber', x.funded ? 'fund' : 'over budget') : '') + '</td></tr>').join('') + '</table>' +
    '<p class="muted">Index = value ÷ cost, less 10% per risk step above 1. With a budget, proposals are funded in index order until it runs out.</p></div></div>';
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
  el.innerHTML = (o.length ? '<div class="panel-grid">' + o.map((x, i) => {
    const krs = x.keyResults, krPct = krs.length ? Math.round(krs.reduce((s, k) => s + pct(k), 0) / krs.length) : null, linked = P.projects.filter(p => x.projects.includes(p.id));
    const delivery = linked.length ? Math.round(linked.reduce((s, p) => s + p.metrics.percentComplete, 0) / linked.length) : null;
    return '<div><h3>' + esc(x.name) + (can ? ' <button class="link" data-edit="' + i + '">Edit</button> <button class="link" data-rm="' + i + '">Remove</button>' : '') + '</h3>' +
      tiles([{ label: 'Key results', value: krPct == null ? '–' : krPct + '%', pct: krPct }, { label: 'Delivery of linked projects', value: delivery == null ? '–' : delivery + '%', pct: delivery }, ...linked.map(p => ({ label: p.key, value: p.metrics.percentComplete + '%', status: p.health.status, note: p.health.status }))]) +
      (krs.length ? '<table class="data"><tr><th class="l">Key result</th><th>Current</th><th>Target</th><th>Progress</th></tr>' + krs.map(k => '<tr><td class="l">' + esc(k.name) + '</td><td>' + k.current + '</td><td>' + k.target + '</td><td>' + meter(pct(k)) + pct(k) + '%</td></tr>').join('') + '</table>' : '<p class="muted">No key results yet.</p>') + '</div>';
  }).join('') + '</div>' : '<p class="muted">No objectives yet.</p>') + (can ? '<div class="row-actions"><button id="objAdd">Add objective</button></div>' : '');
  if (!can) return;
  const edit = async i => {
    const x = o[i] ?? { id: uid(), name: '', keyResults: [], projects: [] };
    const c = await dialog(o[i] ? 'Edit objective' : 'New objective', '<label>Objective <input id="objName" value="' + esc(x.name) + '"></label>' +
      '<table class="data"><tr><th class="l">Key result</th><th>Current</th><th>Target</th></tr>' + [...x.keyResults, { name: '', current: 0, target: 1 }].map(k => '<tr data-kr><td class="l"><input data-k="name" aria-label="Key result" value="' + esc(k.name) + '"></td><td><input type="number" data-k="current" aria-label="Current" value="' + k.current + '"></td><td><input type="number" data-k="target" aria-label="Target" value="' + k.target + '"></td></tr>').join('') + '</table>' +
      '<p class="muted">Fill the empty row to add a key result; clear a name to remove one.</p>' + checks('Linked projects', 'objProj', P.projects.map(p => [p.id, p.key + ' ' + p.name]), x.projects), SAVE);
    if (c !== 'ok') return;
    const next = { ...x, name: val('objName').trim(), keyResults: [...$('dialog').querySelectorAll('tr[data-kr]')].map(tr => ({ name: tr.querySelector('[data-k=name]').value.trim(), current: Number(tr.querySelector('[data-k=current]').value) || 0, target: Number(tr.querySelector('[data-k=target]').value) || 0 })).filter(k => k.name),
      projects: [...x.projects.filter(id => !P.projects.some(p => p.id === id)), ...ticked('objProj')] };
    if (!next.name) return toast('Name the objective.', 'error');
    savePortfolio({ ...P.portfolio, objectives: o[i] ? o.map((y, j) => (j === i ? next : y)) : [...o, next] });
  };
  el.querySelector('#objAdd').onclick = () => edit(-1);
  el.querySelectorAll('[data-edit]').forEach(b => (b.onclick = () => edit(Number(b.dataset.edit))));
  el.querySelectorAll('[data-rm]').forEach(b => (b.onclick = async () => { const i = Number(b.dataset.rm); if (await confirmRemove('the objective "' + o[i].name + '"')) savePortfolio({ ...P.portfolio, objectives: o.filter((_, j) => j !== i) }); }));
}

// ---------------------------------------------------------------- portfolio scenarios

function scenarios(el) {
  const list = P.portfolio.scenarios, can = P.roles.managePortfolio, cur = list.find(s => s.id === P.ui.scenario) ?? null;
  const items = [...P.projects.map(p => ({ id: p.id, name: p.key + ' ' + p.name })), ...P.portfolio.demand.filter(d => d.status !== 'rejected').map(d => ({ id: d.id, name: 'Proposal: ' + d.name }))];
  el.innerHTML = '<p class="muted">What-if for the whole portfolio: move projects or proposals by weeks, or leave them out, and see the effect on role capacity. Nothing in Jira changes.</p>' +
    '<div class="row-actions"><select id="scPick">' + options([['', 'Choose a scenario…'], ...list.map(s => [s.id, s.name])], P.ui.scenario) + '</select>' + (can ? '<button id="scNew">New scenario</button>' : '') + '</div>' +
    (cur ? '<div class="panel-grid"><div><table class="data"><tr><th class="l">Project or proposal</th><th>Shift (weeks)</th><th>Included</th></tr>' + items.map(x => '<tr data-it="' + esc(x.id) + '"><td class="l">' + esc(x.name) + '</td><td><input type="number" data-k="shift" aria-label="Shift in weeks" value="' + (cur.shifts[x.id] ?? 0) + '"></td><td><input type="checkbox" data-k="in" aria-label="Included"' + (cur.excluded.includes(x.id) ? '' : ' checked') + '></td></tr>').join('') + '</table>' +
      (can ? '<div class="row-actions"><button id="scSave" class="primary">Save scenario</button><button id="scDel">Delete</button></div>' : '') + '</div><div><h3>Overloaded role-months</h3><div id="scCompare"></div></div></div><div id="scCap"></div>' : '');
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

/** Access roles: people key, groups key, title, what it allows. */
const ACCESS = [['finance', 'financeGroups', 'Finance viewers', 'see rates, budgets and costs'], ['managers', 'managerGroups', 'Resource managers', 'change the resource directory, decide bookings, see costs'],
  ['portfolio', 'portfolioGroups', 'Portfolio managers', 'edit the portfolio'], ['appManagers', 'appManagerGroups', 'App managers', 'a Jira admin\'s rights in this app, and admin of every project\'s planner settings']];
/** A Jira user found by `query`: the only match, or the one picked in a dialog; null when none or cancelled. */
async function pickUser(query, skip = () => false) {
  const users = (await call('searchUsers', { query })).users.filter(u => !skip(u.accountId));
  if (!users.length) { toast('No Jira user matches "' + query + '".'); return null; }
  if (users.length === 1) return users[0];
  const c = await dialog('Choose a Jira user', '<label>User <select id="userPick">' + options(users.map(u => [u.accountId, u.name])) + '</select></label>', [['cancel', 'Cancel'], ['ok', 'Choose', true]]);
  return c === 'ok' ? users.find(x => x.accountId === $('userPick').value) : null;
}

function admin(el) {
  // Unsaved access edits survive redraws until Save.
  const access = (P.ui.access ??= P.org.settings ? Object.fromEntries(ACCESS.flatMap(([k, g]) => [[k, [...(P.org.settings[k] ?? [])]], [g, [...(P.org.settings[g] ?? [])]]])) : null);
  const dir = P.org.resources, can = P.roles.manageResources, canPf = P.roles.managePortfolio, nodes = P.portfolio.nodes, list = s => (s ?? []).join(', ');
  const acts = (attr, i, remove) => '<td><button class="link" data-' + attr + '="' + i + '">Edit</button>' + (remove ? ' <button class="link" data-rm="' + i + '">Remove</button>' : '') + '</td>';
  const keyOf = id => { const p = P.all.find(x => x.id === id); return p ? p.key : id; };
  el.innerHTML = '<h3>Resource directory</h3><p class="muted">People are Jira users. Rates are visible only to resource managers and finance viewers.</p>' +
    '<table class="data"><tr><th class="l">Name</th><th class="l">Role</th><th class="l">Team</th><th>Max units</th><th class="l">Skills (level 1–5)</th>' + (P.roles.seeCosts ? '<th class="l">Rate per hour</th>' : '') + '<th class="l">Absences</th><th class="l">Billable</th>' + (can ? '<th></th>' : '') + '</tr>' +
    dir.map((r, i) => '<tr><td class="l">' + esc(r.name) + (r.generic ? ' <span class="muted">placeholder</span>' : '') + '</td><td class="l">' + esc(r.role) + '</td><td class="l">' + esc(r.team ?? '') + '</td><td>' + r.units + '%</td>' +
      '<td class="l">' + esc(r.skills.map(s => s.skill + ' ' + s.level).join(', ')) + '</td>' + (P.roles.seeCosts ? '<td class="l">' + esc(r.rates.map(x => x.rate + ' from ' + fmtDate(x.from)).join('; ')) + '</td>' : '') +
      '<td class="l">' + esc(r.absences.map(a => fmtDate(a.from) + (a.to !== a.from ? ' – ' + fmtDate(a.to) : '') + (a.reason ? ' ' + a.reason : '')).join('; ')) + '</td><td class="l">' + (r.billable !== false ? 'yes' : 'no') + '</td>' + (can ? acts('r', i, true) : '') + '</tr>').join('') + '</table>' +
    (can ? '<div class="row-actions"><input id="userQ" placeholder="Find a Jira user…" aria-label="Find a Jira user"><button id="userAdd">Add user</button><button id="genAdd">Add placeholder (to hire)</button></div>' : '<p class="muted">Only resource managers change the directory.</p>') +
    '<div class="panel-grid"><div><h3>Portfolio structure</h3><p class="muted">The app appears only in the projects of a portfolio or program: adding a project here turns on its Project plan tab, issue panel and settings; removing it hides them.</p>' + (nodes.length ? '<table class="data"><tr><th class="l">Name</th><th class="l">Kind</th><th class="l">Part of</th><th>Priority</th><th class="l">Projects</th>' + (canPf ? '<th></th>' : '') + '</tr>' + nodes.map((n, i) => '<tr><td class="l">' + esc(n.name) + '</td><td class="l">' + esc(n.kind) + '</td><td class="l">' + esc(nodes.find(x => x.id === n.parent)?.name ?? '—') + '</td><td>' + n.priority + '</td>' +
      '<td class="l">' + esc(n.projects.map(keyOf).join(', ')) + '</td>' + (canPf ? acts('n', i) : '') + '</tr>').join('') + '</table>' : '<p class="muted">No portfolio or program yet.</p>') +
    (canPf ? '<div class="row-actions"><button id="nodeAdd">Add portfolio or program</button></div>' : '') + '</div>' +
    (P.org.settings ? '<div class="stack"><h3>Access (Jira administrators and app managers)</h3><p class="muted">Jira admins and app managers always have every right. Add people by name, or Jira groups.</p>' +
      ACCESS.map(([k, g, title, what]) => '<div class="access"><b>' + title + '</b> <small class="muted">' + what + '</small><div class="chips">' +
        (access[k].map(id => '<span class="chip' + (P.org.names?.[id] ? '' : ' bad') + '">' + esc(P.org.names?.[id] ?? id + ' (not a Jira user)') + ' <button class="link" data-acrm="' + k + '" data-id="' + esc(id) + '" aria-label="Remove ' + esc(P.org.names?.[id] ?? id) + '">×</button></span>').join('') || '<span class="muted">nobody</span>') + '</div>' +
        '<div class="row-actions"><input id="acQ-' + k + '" placeholder="Name or email…" aria-label="Find a person for ' + title + '"><button data-acadd="' + k + '">Add person</button></div>' +
        '<label>Jira groups (comma separated) <input id="acG-' + k + '" value="' + esc(list(access[g])) + '"></label></div>').join('') +
      '<div class="row-actions"><button id="acSave" class="primary">Save access</button></div></div>' : '') + '</div>';

  // Each edit is one dialog and saves at once, so nothing waits on a page-level Save.
  const saveDir = async list2 => { try { const r = await call('saveResources', { resources: list2, rev: P.org.resourcesRev }); Object.assign(P.org, { resources: r.resources, resourcesRev: r.resourcesRev }); toast('Directory saved.'); draw(); } catch (e) { toast(e.message, 'error'); } };
  const editRes = async i => {
    const r = dir[i] ?? { id: 'g:' + uid(), name: '', generic: true, role: '', team: '', units: 100, skills: [], rates: [], absences: [], billable: true };
    const c = await dialog(dir[i] ? r.name : 'New placeholder (to hire)', '<label>Name <input id="rName" value="' + esc(r.name) + '"></label><label>Role <input id="rRole" list="rRoles" value="' + esc(r.role) + '"><datalist id="rRoles">' + [...new Set(dir.map(x => x.role).filter(Boolean))].map(x => '<option value="' + esc(x) + '">').join('') + '</datalist><small>Capacity is counted per role: reuse an existing name where it fits.</small></label>' +
      '<label>Team <input id="rTeam" value="' + esc(r.team ?? '') + '"></label><label>Max units % <input type="number" id="rUnits" min="0" value="' + r.units + '"></label>' +
      '<label>Skills <input id="rSkills" value="' + esc(r.skills.map(s => s.skill + ':' + s.level).join(', ')) + '"><small>Skill and level 1–5, comma separated: SCADA:5, ICCP:4</small></label>' +
      (P.roles.seeCosts ? '<label>Rates <input id="rRates" value="' + esc(r.rates.map(x => x.from + ':' + x.rate).join('; ')) + '"><small>Per hour, from a date: 2026-01-01:80; 2027-01-01:90</small></label>' : '') +
      '<label>Absences <input id="rAbs" value="' + esc(r.absences.map(a => (a.to !== a.from ? a.from + '..' + a.to : a.from) + (a.reason ? ' ' + a.reason : '')).join('; ')) + '"><small>Days or ranges, with an optional reason: 2027-01-11..2027-01-15 Vacation; 2027-02-03</small></label>' +
      '<label class="check"><input type="checkbox" id="rBill"' + (r.billable !== false ? ' checked' : '') + '> Billable</label>', SAVE);
    if (c !== 'ok') return;
    const next = { ...r, name: val('rName').trim(), role: val('rRole').trim(), team: val('rTeam').trim(), units: Number(val('rUnits')) || 0, billable: $('rBill').checked,
      skills: val('rSkills').split(',').map(s => s.split(':')).filter(x => x[0]?.trim()).map(([skill, level]) => ({ skill: skill.trim(), level: Math.max(1, Math.min(5, Number(level) || 3)) })),
      rates: P.roles.seeCosts ? val('rRates').split(';').map(s => s.split(':')).filter(x => x[0]?.trim()).map(([from, rate]) => ({ from: from.trim(), rate: Number(rate) || 0 })) : r.rates,
      absences: val('rAbs').split(';').map(s => s.trim()).filter(Boolean).map(s => { const [range, ...why] = s.split(' '), [from, to] = range.split('..'); return { from, to: to ?? from, reason: why.join(' ') }; }) };
    if (!next.name) return toast('Give the person or placeholder a name.', 'error');
    saveDir(dir[i] ? dir.map((x, j) => (j === i ? next : x)) : [...dir, next]);
  };
  el.querySelectorAll('[data-r]').forEach(b => (b.onclick = () => editRes(Number(b.dataset.r))));
  el.querySelectorAll('[data-rm]').forEach(b => (b.onclick = async () => { const i = Number(b.dataset.rm); if (await confirmRemove(dir[i].name + ' from the directory')) saveDir(dir.filter((_, j) => j !== i)); }));
  if (can) {
    el.querySelector('#genAdd').onclick = () => editRes(-1);
    el.querySelector('#userAdd').onclick = async () => {
      const u = await pickUser($('userQ').value, id => dir.some(r => r.id === id));
      if (!u) return;
      saveDir([...dir, { id: u.accountId, accountId: u.accountId, name: u.name, generic: false, role: '', team: '', units: 100, skills: [], rates: [], absences: [], billable: true }]);
    };
  }
  const editNode = async i => {
    const n = nodes[i] ?? { id: uid(), name: '', kind: 'program', parent: null, projects: [], priority: 500 };
    const c = await dialog(nodes[i] ? n.name : 'New portfolio or program', '<label>Name <input id="nName" value="' + esc(n.name) + '"></label><label>Kind <select id="nKind">' + options([['portfolio', 'portfolio'], ['program', 'program']], n.kind) + '</select></label>' +
      '<label>Part of <select id="nParent">' + options([['', '—'], ...nodes.filter(x => x.id !== n.id).map(x => [x.id, x.name])], n.parent ?? '') + '</select></label><label>Priority (0–1000) <input type="number" id="nPrio" min="0" max="1000" value="' + n.priority + '"><small>Higher keeps its dates when people are leveled across projects.</small></label>' +
      checks('Projects', 'nProj', P.all.map(p => [p.id, p.key + ' ' + p.name]), n.projects), SAVE);
    if (c !== 'ok') return;
    const next = { ...n, name: val('nName').trim(), kind: val('nKind'), parent: val('nParent') || null, priority: Number(val('nPrio')) || 0, projects: [...n.projects.filter(id => !P.all.some(p => p.id === id)), ...ticked('nProj')] };
    if (!next.name) return toast('Name the portfolio or program.', 'error');
    await savePortfolio({ ...P.portfolio, nodes: nodes[i] ? nodes.map((x, j) => (j === i ? next : x)) : [...nodes, next] });
    load().catch(e => notice(e.message));
  };
  el.querySelectorAll('[data-n]').forEach(b => (b.onclick = () => editNode(Number(b.dataset.n))));
  if (el.querySelector('#nodeAdd')) el.querySelector('#nodeAdd').onclick = () => editNode(-1);
  const keepGroups = () => { for (const [k, g] of ACCESS) access[g] = $('acG-' + k).value.split(',').map(s => s.trim()).filter(Boolean); };
  el.querySelectorAll('[data-acrm]').forEach(b => (b.onclick = () => { keepGroups(); access[b.dataset.acrm] = access[b.dataset.acrm].filter(id => id !== b.dataset.id); draw(); }));
  el.querySelectorAll('[data-acadd]').forEach(b => (b.onclick = async () => {
    const k = b.dataset.acadd, u = await pickUser($('acQ-' + k).value, id => access[k].includes(id));
    if (!u) return;
    keepGroups(); access[k].push(u.accountId); P.org.names = { ...P.org.names, [u.accountId]: u.name }; draw();
  }));
  if (el.querySelector('#acSave')) el.querySelector('#acSave').onclick = async () => {
    keepGroups();
    try { P.org.settings = (await call('saveOrgSettings', { settings: access })).settings; P.ui.access = null; toast('Access saved. People get their new rights when they reload.'); draw(); } catch (e) { toast(e.message, 'error'); }
  };
}


const VIEWS = { overview, timeline, resources, capacity: el => capacity(el), priorities, objectives, scenarios, admin };
/** Resource managers see on the tab how many booking requests wait for them. */
function drawTabs() {
  const waiting = P.roles.manageResources ? (P.org.bookings ?? []).filter(b => b.status === 'requested').length : 0, tab = $('tabs').querySelector('[data-tab=resources]');
  tab.innerHTML = 'People across projects' + (waiting ? ' <span class="count" title="Booking requests to decide">' + waiting + '</span>' : '');
}
function draw() {
  markTab($('tabs'), P.tab);
  try { VIEWS[P.tab]($('view')); } catch (e) { $('view').innerHTML = '<p class="notice">' + esc(e.message) + '</p>'; console.error(e); }
}
$('tabs').onclick = e => { const b = e.target.closest('button[data-tab]'); if (b) { P.tab = b.dataset.tab; enter(); draw(); } };
/** Plays the entrance animation for a tab change, not for the redraws after each edit. */
function enter() { const v = $('view'); v.classList.add('enter'); clearTimeout(v.enterTimer); v.enterTimer = setTimeout(() => v.classList.remove('enter'), 900); }
plannerLocation().then(loc => {
  const tab = new URLSearchParams(loc.search).get('tab') ?? loc.hash.slice(1);
  if (Object.hasOwn(VIEWS, tab)) P.tab = tab;
  return load();
}).catch(e => { notice(e.message); $('view').innerHTML = ''; });

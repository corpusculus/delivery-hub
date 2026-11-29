// Jira issue panel: this issue's place in the project plan (dates, slack, links, people, warnings). Read-only; edits happen in the planner.
import { call, isLocal } from '../common/backend.js';
import { $, esc, fmtDate } from '../common/ui.js';
import { badge } from '../common/charts.js';
import { schedule } from '../../src/scheduler/schedule.js';
import { absenceMap } from '../../src/scheduler/resources.js';

const days = (m, per) => Math.round(m / per * 10) / 10 + 'd';

/** The issue, and whether this page is the issue action (a modal with buttons) or the issue panel. */
async function context() {
  if (isLocal) { const q = new URLSearchParams(location.search); return { id: q.get('issue') ?? '10105', action: q.has('action'), projectKey: 'ADMS' }; }
  const ext = (await (await import('@forge/bridge')).view.getContext()).extension;
  return { id: String(ext.issue.id), action: ext.type === 'jira:issueAction', projectKey: ext.project?.key };
}
async function openPlanner(projectKey) {
  if (isLocal) return (location.href = '../planner/index.html');
  const { router, view } = await import('@forge/bridge');
  await router.navigate({ target: 'module', moduleKey: 'pm-planner', projectKey });
  view.close().catch(() => {});
}

async function show() {
  const [ctx, res] = await Promise.all([context(), call('getPlan')]), id = ctx.id;
  const p = res.plan, r = schedule(p, { today: new Date().toISOString().slice(0, 10), absences: absenceMap(res.resources) }), t = p.tasks.find(x => x.id === id), s = r.byId.get(id), per = p.calendar.dayMinutes;
  const raid = res.raid.find(x => x.id === id);
  if (raid) { $('root').innerHTML = '<p>' + esc(raid.kind) + (raid.probability ? ' · probability ' + raid.probability + ', impact ' + raid.impact : '') + '</p><p>' + esc(raid.mitigation) + '</p>'; return; }
  const actions = extra => (ctx.action ? '<div class="row-actions" style="margin-top:10px">' + extra + '<button class="primary" id="openPlanner">Open the Gantt</button></div>' : '');
  const wire = () => { if ($('openPlanner')) $('openPlanner').onclick = () => openPlanner(ctx.projectKey); };
  if (!t) { $('root').innerHTML = '<p class="muted">This issue is not in the project plan: the plan\'s scope (a project admin sets it in the planner settings) leaves it out.</p>' + actions(''); wire(); return; }
  if (t.excluded) {
    $('root').innerHTML = '<p class="muted">Excluded from the plan.</p>' + actions('<button id="include">Add to plan</button>');
    wire();
    if ($('include')) $('include').onclick = async () => { $('include').disabled = true; try { await call('includeIssue', { id }); show(); } catch (e) { $('root').insertAdjacentHTML('beforeend', '<p class="notice">' + esc(e.message) + '</p>'); } };
    return;
  }
  const name = x => { const o = p.tasks.find(y => y.id === x); return o ? (o.key ? o.key + ' ' : '') + o.name : x; };
  const res2 = rid => res.resources.find(x => x.id === rid)?.name ?? rid;
  const row = (k, v) => '<span>' + k + '</span><div>' + v + '</div>';
  $('root').innerHTML = '<div class="grid">' +
    row('Planned', s ? fmtDate(s.startDate) + ' → ' + fmtDate(s.finishDate) + (s.summary ? ' (from subtasks)' : '') : '–') +
    row('Duration', t.milestone ? 'milestone' : days(t.duration ?? 0, per)) +
    row('Slack', s ? days(s.ts, per) + (s.critical ? ' ' + badge('red', 'critical') : '') : '–') +
    (t.constraint || t.snet ? row('Constraint', esc(t.constraint ? t.constraint.type + ' ' + (t.constraint.date ?? '') : 'SNET ' + t.snet)) : '') +
    (t.deadline ? row('Deadline', t.deadline) : '') +
    (t.assignments?.length ? row('People', esc(t.assignments.map(a => res2(a.resource) + ' ' + a.units + '% ' + a.role).join(', '))) : '') +
    (t.gate ? row('Stage gate', badge(t.gate.status === 'approved' ? 'green' : t.gate.status === 'rejected' ? 'red' : 'amber', t.gate.status)) : '') + '</div>' +
    '<h4>Waits for</h4>' + (p.links.filter(l => l.to === id).map(l => '<div>' + esc(name(l.from)) + ' ' + l.type + (l.lag ? ' ' + days(l.lag, per) : '') + '</div>').join('') || '<div class="muted">nothing</div>') +
    '<h4>Holds up</h4>' + (p.links.filter(l => l.from === id).map(l => '<div>' + esc(name(l.to)) + '</div>').join('') || '<div class="muted">nothing</div>') +
    (s?.warnings.length ? '<h4>Warnings</h4>' + s.warnings.map(w => '<div>⚠ ' + esc(w) + '</div>').join('') : '') +
    (ctx.action ? '<p class="muted">In the plan.</p>' + actions('') : '<p class="muted">Plan it in Delivery Hub Projects (project sidebar).</p>');
  wire();
}
show().catch(e => { $('root').innerHTML = '<p class="notice">' + esc(e.message) + '</p>'; });

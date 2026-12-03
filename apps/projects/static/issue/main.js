// Jira issue panel: this issue's place in the project plan as last saved (dates, slack, links, people). Read-only; edits happen in the planner.
import { call, isLocal, openPage } from '../common/backend.js';
import { $, esc, fmtDate } from '../common/ui.js';
import { badge } from '../common/charts.js';

const days = (m, per) => Math.round(m / per * 10) / 10 + 'd';

/** The issue, and whether this page is the issue action (a modal with buttons) or the issue panel. */
async function context() {
  if (isLocal) { const q = new URLSearchParams(location.search); return { id: q.get('issue') ?? '10105', action: q.has('action'), projectKey: q.get('project') ?? 'ADMS' }; }
  const ext = (await (await import('@forge/bridge')).view.getContext()).extension;
  return { id: String(ext.issue.id), action: ext.type === 'jira:issueAction', projectKey: ext.project?.key };
}
async function show() {
  const [ctx, res] = await Promise.all([context(), call('getIssue')]), id = ctx.id;
  const t = res.task, per = res.settings.calendar.dayMinutes, raid = res.raid;
  if (raid) { $('root').innerHTML = '<p>' + esc(raid.kind) + (raid.probability ? ' · probability ' + esc(raid.probability) + ', impact ' + esc(raid.impact) : '') + '</p><p>' + esc(raid.mitigation) + '</p>'; return; }
  const actions = extra => '<div class="row-actions" style="margin-top:10px">' + extra + '<button class="primary" id="openPlanner">Open in project plan</button></div>';
  const wire = () => { if ($('openPlanner')) $('openPlanner').onclick = async () => {
    try {
      await openPage('pm-planner', ctx.projectKey ?? t?.key?.split('-')[0], { task: id });
      if (ctx.action && !isLocal) (await import('@forge/bridge')).view.close().catch(() => {});
    } catch (err) { $('root').insertAdjacentHTML('beforeend', '<p role="alert">' + esc(err.message) + '</p>'); }
  }; };
  if (!t) { $('root').innerHTML = '<p class="muted">This issue is not in the project plan: the plan\'s scope (a project admin sets it in the planner settings) leaves it out.</p>' + actions(''); wire(); return; }
  if (t.excluded) {
    $('root').innerHTML = '<p class="muted">Excluded from the plan.</p>' + actions('<button id="include">Add to plan</button>');
    wire();
    if ($('include')) $('include').onclick = async () => { $('include').disabled = true; try { await call('includeIssue', { id }); show(); } catch (e) { $('root').insertAdjacentHTML('beforeend', '<p class="notice">' + esc(e.message) + '</p>'); } };
    return;
  }
  // What the last save published: Jira's dates and the Schedule status and Total slack fields.
  const pub = t.saved?.pub, slack = pub?.slack, status = ['Late', 'Critical', 'On track', 'Done'].includes(pub?.status) ? pub.status : null;
  const res2 = rid => res.resources.find(x => x.id === rid)?.name ?? rid;
  const row = (k, v) => '<span>' + k + '</span><div>' + v + '</div>';
  $('root').innerHTML = '<div class="grid">' +
    row('Planned', t.jira.start || t.jira.due ? fmtDate(t.jira.start) + ' → ' + fmtDate(t.jira.due) : '–') +
    (t.jira.teamDate ? row('Team date', fmtDate(t.jira.teamDate) + (t.jira.teamDate === t.jira.due ? ' · Agreed' : ' · Proposal to review')) : '') +
    row('Duration', t.milestone ? 'milestone' : days(t.duration ?? 0, per)) +
    row('Slack', (Number.isFinite(slack) ? slack + 'd' : '–') + (status ? ' ' + badge(status === 'Late' ? 'red' : status === 'Critical' ? 'amber' : 'green', status) : '')) +
    (t.constraint || t.snet ? row('Constraint', esc(t.constraint ? t.constraint.type + ' ' + (t.constraint.date ?? '') : 'SNET ' + t.snet)) : '') +
    (t.deadline ? row('Deadline', esc(t.deadline)) : '') +
    (t.assignments?.length ? row('People', esc(t.assignments.map(a => res2(a.resource) + ' ' + a.units + '% ' + a.role).join(', '))) : '') +
    (t.gate ? row('Stage gate', badge(t.gate.status === 'approved' ? 'green' : t.gate.status === 'rejected' ? 'red' : 'amber', t.gate.status)) : '') + '</div>' +
    '<h4>Waits for</h4>' + (res.waitsFor.map(l => '<div>' + esc(l.key) + ' ' + l.type + (l.lag ? ' ' + days(l.lag, per) : '') + '</div>').join('') || '<div class="muted">nothing</div>') +
    '<h4>Holds up</h4>' + (res.holdsUp.map(k => '<div>' + esc(k) + '</div>').join('') || '<div class="muted">nothing</div>') +
    actions('');
  wire();
}
show().catch(e => { $('root').innerHTML = '<p class="notice">' + esc(e.message) + '</p>'; });

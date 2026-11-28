// Jira dashboard gadget: one project's health, finish, progress, next milestones and risks. Edit mode picks the project.
import { call, isLocal } from '../common/backend.js';
import { $, esc, options } from '../common/ui.js';
import { tiles, badge } from '../common/charts.js';
import { schedule } from '../../src/scheduler/schedule.js';
import { planMetrics, health, DEFAULT_HEALTH_RULES } from '../../src/scheduler/quality.js';

const today = new Date().toISOString().slice(0, 10);

async function context() {
  if (isLocal) return { config: { projectId: new URLSearchParams(location.search).get('project') ?? '10000' }, edit: location.hash === '#edit' };
  const { view } = await import('@forge/bridge'), ctx = await view.getContext();
  return { config: ctx.extension.gadgetConfiguration ?? {}, edit: ctx.extension.entryPoint === 'edit', submit: v => view.submit(v) };
}

async function edit(ctx) {
  const { projects } = await call('listProjects', { query: '' });
  $('root').innerHTML = '<label>Project <select id="proj">' + options(projects.map(p => [p.id, p.key + ' ' + p.name]), ctx.config.projectId) + '</select></label> <button class="primary" id="ok">Save</button>';
  $('ok').onclick = () => (ctx.submit ? ctx.submit({ projectId: $('proj').value }) : (location.search = '?project=' + $('proj').value));
}

async function show(ctx) {
  if (!ctx.config.projectId) { $('root').innerHTML = '<p>Edit this gadget to choose a project.</p>'; return; }
  const [p] = (await call('getProjectsData', { ids: [ctx.config.projectId] })).projects;
  if (!p) { $('root').innerHTML = '<p>You cannot see this project.</p>'; return; }
  const r = schedule(p.plan, { today }), baseline = p.baseline ? new Map(p.baseline.map(x => [x[0], x])) : null;
  const m = { ...planMetrics(p.plan, r, { today, baseline }), highRisks: p.raid.filter(x => x.kind === 'risk' && !x.done && (x.probability ?? 0) * (x.impact ?? 0) >= 15).length };
  const h = health(m, p.settings.healthRules ?? DEFAULT_HEALTH_RULES);
  const next = p.plan.tasks.filter(t => t.milestone && !t.done).map(t => [t, r.byId.get(t.id)]).filter(x => x[1]).sort((a, b) => (a[1].finishDate < b[1].finishDate ? -1 : 1)).slice(0, 3);
  const key = p.plan.tasks.find(t => t.key)?.key.split('-')[0] ?? '';
  $('root').innerHTML = '<h2>' + esc(key) + ' ' + badge(h.status, h.status) + '</h2>' + (h.reasons.length ? '<p class="muted">' + esc(h.reasons.join(' · ')) + '</p>' : '') +
    tiles([{ label: 'Planned finish', value: r.finishDate }, { label: 'vs baseline', value: m.finishVarianceDays == null ? '–' : (m.finishVarianceDays > 0 ? '+' : '') + m.finishVarianceDays + 'd' }, { label: 'Complete', value: m.percentComplete + '%' }, { label: 'Overdue', value: String(m.overdueTasks) }, { label: 'High risks', value: String(m.highRisks) }]) +
    '<b>Next milestones</b><ul>' + (next.map(([t, s]) => '<li>' + esc(t.name) + ' — ' + s.finishDate + (s.ts < 0 ? ' ' + badge('red', 'at risk') : '') + '</li>').join('') || '<li>None.</li>') + '</ul>';
}

context().then(ctx => (ctx.edit ? edit(ctx) : show(ctx))).catch(e => { $('root').innerHTML = '<p class="notice">' + esc(e.message) + '</p>'; });

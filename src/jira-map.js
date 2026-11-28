// Jira issues ⇄ plan. The schedule lives on the issues: Start date / Due date fields, issue links of one type,
// and the issue property `pmplanner` for what Jira has no field for. Used by the browser and the backend.
import { createCalendar } from './scheduler/calendar.js';

export const PROPERTY = 'pmplanner';
const keyNumber = key => Number(String(key ?? '').split('-').pop()) || 0;
const isoOrNull = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** Jira fields the planner reads. */
export const issueFields = settings => ['summary', 'status', 'assignee', 'parent', 'duedate', 'issuetype', 'timeoriginalestimate', 'timespent', 'issuelinks', ...(settings.startField ? [settings.startField] : [])];

/** Search issues (as returned by /search/jql with properties) → plan { tasks, links }. */
export function toPlan(issues, settings) {
  const cal = createCalendar(settings.calendar, settings.projectStart), ids = new Set(issues.map(i => String(i.id)));
  const tasks = issues.map(issue => {
    const f = issue.fields ?? {}, p = issue.properties?.[PROPERTY] ?? null;
    const start = isoOrNull(f[settings.startField]), due = isoOrNull(f.duedate);
    // Issues not planned yet keep the dates they have in Jira: their start as "no earlier than", the span as duration.
    const guess = f.timeoriginalestimate > 0 ? Math.round(f.timeoriginalestimate / 60)
      : start && due && due >= start ? cal.toWorkEnd(due) - cal.toWork(start) : settings.calendar.dayMinutes;
    const parent = p ? p.parent ?? null : f.parent?.id != null && ids.has(String(f.parent.id)) ? String(f.parent.id) : null;
    return {
      id: String(issue.id), key: issue.key, name: f.summary ?? issue.key, type: f.issuetype?.name ?? '',
      parent, order: p?.order ?? keyNumber(issue.key),
      duration: p?.duration ?? guess, milestone: p?.milestone ?? false, mode: p?.mode ?? 'auto',
      start: p?.start ?? undefined, snet: p ? p.snet ?? undefined : start ?? undefined, deadline: p?.deadline ?? undefined,
      progress: p?.progress ?? 0, excluded: p?.excluded ?? false,
      done: f.status?.statusCategory?.key === 'done', status: f.status?.name ?? '', assignee: f.assignee?.displayName ?? '',
      estimate: f.timeoriginalestimate > 0 ? Math.round(f.timeoriginalestimate / 60) : 0, spent: f.timespent > 0 ? Math.round(f.timespent / 60) : 0,
      jira: { start, due, summary: f.summary ?? issue.key }, saved: p
    };
  });
  const preds = new Map(issues.map(i => [String(i.id), i.properties?.[PROPERTY]?.preds ?? {}]));
  const links = [];
  for (const issue of issues)
    for (const l of issue.fields?.issuelinks ?? []) {
      // On the predecessor the link shows its outward side ("blocks"); each link is read once, from that end.
      if (l.type?.name !== settings.linkType || !l.outwardIssue || !ids.has(String(l.outwardIssue.id))) continue;
      const from = String(issue.id), to = String(l.outwardIssue.id), extra = preds.get(to)[from] ?? {};
      links.push({ from, to, type: extra.type ?? 'FS', lag: extra.lag ?? 0, jiraId: String(l.id) });
    }
  return { tasks, links };
}

/** The `pmplanner` property of a task: only what differs from the defaults, in a fixed key order. */
export function propertyOf(task, links) {
  const p = { v: 1, parent: task.parent ?? null, order: task.order ?? 0, duration: task.duration ?? 0 };
  if (task.milestone) p.milestone = true;
  if (task.mode === 'manual') { p.mode = 'manual'; if (task.start) p.start = task.start; }
  if (task.snet) p.snet = task.snet;
  if (task.deadline) p.deadline = task.deadline;
  if (task.progress) p.progress = task.progress;
  if (task.excluded) p.excluded = true;
  const preds = {};
  for (const l of links) if (l.to === task.id && (l.type !== 'FS' || l.lag)) preds[l.from] = { type: l.type, lag: l.lag };
  if (Object.keys(preds).length) p.preds = preds;
  return p;
}

/**
 * What a save must write to Jira, comparing the plan as loaded with the plan now and its schedule.
 * New tasks are created first (name only); once they have issue ids they show up as updates.
 * Returns { create: [{ tmp, name, milestone }], update: [{ id, key, start, due, property, name? }], linkAdd: [{ from, to }], linkRemove: [{ jiraId }] }.
 */
export function changes(loaded, plan, result) {
  const create = [], update = [];
  for (const t of plan.tasks) {
    if (t.id.startsWith('new:')) { create.push({ tmp: t.id, name: t.name, milestone: !!t.milestone }); continue; }
    const property = propertyOf(t, plan.links), row = result.byId.get(t.id);
    const start = !t.excluded && row ? row.startDate : t.jira?.start ?? null, due = !t.excluded && row ? row.finishDate : t.jira?.due ?? null;
    const datesChanged = start !== (t.jira?.start ?? null) || due !== (t.jira?.due ?? null), renamed = t.name !== t.jira?.summary;
    if (datesChanged || renamed || JSON.stringify(property) !== JSON.stringify(t.saved)) update.push({ id: t.id, key: t.key, start, due, property, ...(renamed ? { name: t.name } : {}) });
  }
  const now = new Set(plan.links.map(l => l.jiraId).filter(Boolean));
  return {
    create, update,
    linkAdd: plan.links.filter(l => !l.jiraId && !l.from.startsWith('new:') && !l.to.startsWith('new:')).map(l => ({ from: l.from, to: l.to })),
    linkRemove: loaded.links.filter(l => l.jiraId && !now.has(l.jiraId)).map(l => ({ jiraId: l.jiraId, from: l.from, to: l.to }))
  };
}

/** Count of issues and links a save would write. */
export const changeCount = c => c.create.length + c.update.length + c.linkAdd.length + c.linkRemove.length;

/** Replace temporary ids of created tasks with their Jira issue ids, everywhere in the plan. */
export function renameTasks(plan, ids) {
  const r = id => ids[id] ?? id;
  return {
    ...plan,
    tasks: plan.tasks.map(t => (ids[t.id] || ids[t.parent] ? { ...t, id: r(t.id), key: t.key ?? ids[t.id + ':key'], parent: t.parent == null ? t.parent : r(t.parent), jira: t.jira ?? { start: null, due: null, summary: t.name }, saved: t.saved ?? null } : t)),
    links: plan.links.map(l => (ids[l.from] || ids[l.to] ? { ...l, from: r(l.from), to: r(l.to) } : l))
  };
}

/** After Jira accepted these updates and links: remember what Jira now holds, so they no longer count as changes. */
export function markSaved(plan, updated, linksAdded) {
  const byId = new Map(updated.map(u => [u.id, u])), added = new Map(linksAdded.map(l => [l.from + '>' + l.to, l.jiraId]));
  return {
    ...plan,
    tasks: plan.tasks.map(t => { const u = byId.get(t.id); return u ? { ...t, jira: { start: u.start, due: u.due, summary: u.name ?? t.jira?.summary }, saved: u.property } : t; }),
    links: plan.links.map(l => (!l.jiraId && added.has(l.from + '>' + l.to) ? { ...l, jiraId: added.get(l.from + '>' + l.to) } : l))
  };
}

// Jira issues ⇄ plan. The schedule lives on the issues: Start date / Due date fields, issue links of one type,
// and the issue property `pmplanner` for what Jira has no field for. Used by the browser and the backend.
import { createCalendar } from './scheduler/calendar.js';
import { FIELDS, check } from './scheduler/commands.js';
import { LINK_TYPES } from './scheduler/schedule.js';

export const PROPERTY = 'pmplanner';
const keyNumber = key => Number(String(key ?? '').split('-').pop()) || 0;
const isoOrNull = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const finiteOr = (v, d) => (Number.isFinite(v) ? v : d);

/** The `pmplanner` property without the values that fail the planner's own checks: anyone who may edit the issue can write it through REST. */
function trusted(p) {
  if (!isObject(p)) return null;
  const valid = (k, v) => {
    if (k === 'parent') return v == null || typeof v === 'string';
    if (k === 'order') return Number.isFinite(v);
    if (k === 'preds') return isObject(v);
    try { if (FIELDS.has(k)) check(k, v); return true; } catch { return false; }
  };
  return Object.fromEntries(Object.entries(p).filter(([k, v]) => valid(k, v)));
}
/** Type and lag of a link from a successor's `preds` entry. */
const linkDetail = extra => ({ type: LINK_TYPES.includes(extra?.type) ? extra.type : 'FS', lag: finiteOr(extra?.lag, 0) });

/** Jira fields the planner reads. */
export const issueFields = settings => [...new Set(['project', 'summary', 'status', 'assignee', 'parent', 'duedate', 'issuetype', 'timeoriginalestimate', 'timespent', 'issuelinks', 'labels', 'resolutiondate', 'components', 'fixVersions', 'priority', 'created', settings.startField, settings.teamDateField !== 'auto' && settings.teamDateField].filter(Boolean))];
/** Planning fields kept in the issue property besides the basics. */
const EXTRA = ['constraint', 'taskType', 'effortDriven', 'work', 'assignments', 'splits', 'levelDelay', 'costs', 'budget', 'priority', 'gate', 'range'];
/** Labels that make an issue a RAID item or change request instead of a scheduled task. */
export const RAID_LABELS = { 'raid-risk': 'risk', 'raid-assumption': 'assumption', 'raid-issue': 'issue', 'raid-dependency': 'dependency', 'change-request': 'change' };
export const raidKind = issue => { for (const l of issue.fields?.labels ?? []) if (RAID_LABELS[l]) return RAID_LABELS[l]; return /^(risk|change request)$/i.test(issue.fields?.issuetype?.name ?? '') ? (/^risk$/i.test(issue.fields.issuetype.name) ? 'risk' : 'change') : null; };

/** RAID items and change requests (Jira issues) → [{ id, key, kind, name, status, done, assignee, created, probability, impact, mitigation, tasks }]. */
export function toRaid(issues) {
  return issues.filter(raidKind).map(i => {
    const f = i.fields ?? {}, raw = i.properties?.[PROPERTY]?.raid, p = isObject(raw) ? raw : {}, n = v => finiteOr(v, null);
    return { id: String(i.id), key: i.key, kind: raidKind(i), name: f.summary ?? i.key, status: f.status?.name ?? '', done: f.status?.statusCategory?.key === 'done', assignee: f.assignee?.displayName ?? '', created: String(f.created ?? '').slice(0, 10), duedate: f.duedate ?? null,
      probability: n(p.probability), impact: n(p.impact), mitigation: typeof p.mitigation === 'string' ? p.mitigation : '', tasks: Array.isArray(p.tasks) ? p.tasks.map(String) : [], cost: n(p.cost), days: n(p.days), saved: i.properties?.[PROPERTY] ?? null };
  });
}

/** Search issues (as returned by /search/jql with properties) → plan { tasks, links }. */
export function toPlan(issues, settings) {
  issues = issues.filter(i => !raidKind(i));
  const cal = createCalendar(settings.calendar, settings.projectStart), ids = new Set(issues.map(i => String(i.id)));
  const props = new Map(issues.map(i => [String(i.id), trusted(i.properties?.[PROPERTY])]));
  const tasks = issues.map(issue => {
    const f = issue.fields ?? {}, p = props.get(String(issue.id));
    const start = isoOrNull(f[settings.startField]), due = isoOrNull(f.duedate);
    // Issues not planned yet keep the dates they have in Jira: their start as "no earlier than", the span as duration;
    // a due date alone as "finish no earlier than".
    const guess = f.timeoriginalestimate > 0 ? Math.round(f.timeoriginalestimate / 60)
      : start && due && due >= start ? cal.toWorkEnd(due) - cal.toWork(start) : settings.calendar.dayMinutes;
    const parent = p ? p.parent ?? null : f.parent?.id != null && ids.has(String(f.parent.id)) ? String(f.parent.id) : null;
    return {
      id: String(issue.id), key: issue.key, name: f.summary ?? issue.key, type: f.issuetype?.name ?? '',
      parent, order: p?.order ?? keyNumber(issue.key),
      duration: p?.duration ?? guess, milestone: p?.milestone ?? false, mode: p?.mode ?? 'auto',
      start: p?.start ?? undefined, snet: p ? p.snet ?? undefined : start ?? undefined, deadline: p?.deadline ?? undefined,
      progress: p?.progress ?? 0, excluded: p?.excluded ?? false,
      done: f.status?.statusCategory?.key === 'done', statusCategory: f.status?.statusCategory?.key ?? 'new', status: f.status?.name ?? '', assignee: f.assignee?.displayName ?? '',
      estimate: f.timeoriginalestimate > 0 ? Math.round(f.timeoriginalestimate / 60) : 0, spent: f.timespent > 0 ? Math.round(f.timespent / 60) : 0,
      labels: f.labels ?? [], components: (f.components ?? []).map(c => c.name), versions: (f.fixVersions ?? []).map(v => v.name), jiraPriority: f.priority?.name ?? '',
      resolved: f.resolutiondate ? String(f.resolutiondate).slice(0, 10) : null, created: f.created ? String(f.created).slice(0, 10) : null,
      ...(!p && !start && due ? { constraint: { type: 'FNET', date: due } } : {}),
      ...Object.fromEntries(EXTRA.filter(k => p?.[k] !== undefined).map(k => [k, p[k]])),
      jira: { start, due, teamDate: isoOrNull(f[settings.teamDateField]), summary: f.summary ?? issue.key }, saved: p
    };
  });
  const links = [];
  for (const issue of issues)
    for (const l of issue.fields?.issuelinks ?? []) {
      // On the predecessor the link shows its outward side ("blocks"); each link is read once, from that end.
      if (l.type?.name !== settings.linkType || !l.outwardIssue || !ids.has(String(l.outwardIssue.id))) continue;
      const from = String(issue.id), to = String(l.outwardIssue.id);
      links.push({ from, to, ...linkDetail(props.get(to)?.preds?.[from]), jiraId: String(l.id) });
    }
  return { tasks, links };
}

/**
 * Predecessors in other projects (cross-project dependencies): links of the dependency type whose source issue is not in the plan.
 * Returns [{ from (external issue id), to, type, lag, jiraId }].
 */
export function externalLinks(issues, settings) {
  const ids = new Set(issues.map(i => String(i.id))), out = [];
  for (const issue of issues.filter(i => !raidKind(i)))
    for (const l of issue.fields?.issuelinks ?? []) {
      if (l.type?.name !== settings.linkType || !l.inwardIssue || ids.has(String(l.inwardIssue.id))) continue;
      const preds = issue.properties?.[PROPERTY]?.preds;
      out.push({ from: String(l.inwardIssue.id), to: String(issue.id), ...linkDetail(isObject(preds) ? preds[l.inwardIssue.id] : null), jiraId: String(l.id) });
    }
  return out;
}

/** An issue of another project as a fixed, read-only task, placed by its published Jira dates. */
export function toExternal(issue, settings, cal) {
  const f = issue.fields ?? {}, start = isoOrNull(f[settings.startField]) ?? isoOrNull(f.duedate) ?? settings.projectStart, due = isoOrNull(f.duedate) ?? start;
  return { id: String(issue.id), key: issue.key, name: f.summary ?? issue.key, external: true, parent: null, order: 1e9, mode: 'manual', start, duration: due >= start ? cal.toWorkEnd(due) - cal.toWork(start) : 0,
    done: f.status?.statusCategory?.key === 'done', status: f.status?.name ?? '', jira: { start, due, summary: f.summary } };
}

/**
 * What the plan publishes to Jira for JQL besides Start/Due: the "Schedule status" and "Total slack (days)" fields.
 * Independent of today's date, so a plan doesn't turn "changed" overnight (JQL already has due < now()).
 */
export function publishedOf(task, row, dayMinutes) {
  if (!row) return null;
  const late = row.warnings.some(w => /after its deadline|no later than|conflicts with/.test(w));
  return { status: task.done ? 'Done' : late ? 'Late' : row.critical ? 'Critical' : 'On track', slack: Math.round(row.ts / dayMinutes * 10) / 10 };
}

/**
 * The `pmplanner` property of a task: only what differs from the defaults, in a fixed key order.
 * `inPlan` (task ids): saved predecessors outside it (issues the saver cannot see) keep their type and lag.
 */
export function propertyOf(task, links, inPlan) {
  const p = { v: 1, parent: task.parent ?? null, order: task.order ?? 0, duration: task.duration ?? 0 };
  if (task.milestone) p.milestone = true;
  if (task.mode === 'manual') { p.mode = 'manual'; if (task.start) p.start = task.start; }
  if (task.snet) p.snet = task.snet;
  if (task.deadline) p.deadline = task.deadline;
  if (task.progress) p.progress = task.progress;
  if (task.excluded) p.excluded = true;
  for (const k of EXTRA) if (task[k] !== undefined && task[k] !== null && task[k] !== false && !(Array.isArray(task[k]) && !task[k].length) && !(k === 'constraint' && task[k].type === 'ASAP')) p[k] = task[k];
  const preds = {};
  if (inPlan) for (const [from, x] of Object.entries(task.saved?.preds ?? {})) if (!inPlan.has(from)) preds[from] = x;
  for (const l of links) if (l.to === task.id && (l.type !== 'FS' || l.lag)) preds[l.from] = { type: l.type, lag: l.lag };
  if (Object.keys(preds).length) p.preds = preds;
  return p;
}

/** JSON with object keys sorted: a property patched elsewhere (keys appended) is not a change. */
const canonical = v => JSON.stringify(v, (k, x) => (isObject(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));

/** The resource responsible for a task: its primary assignment, else the first. */
export const primaryOf = assignments => (assignments?.find(a => a.role === 'primary') ?? assignments?.[0])?.resource ?? null;
/** Longest description written to a new issue (Jira allows 32,767 characters). */
export const MAX_DESCRIPTION = 30000;

/**
 * What a save must write to Jira, comparing the plan as loaded with the plan now and its schedule.
 * New tasks are created first (name, assignee, description); once they have issue ids they show up as updates.
 * `accountOf(resource id)` → the Jira account of a resource (null for placeholders and generic ones). Without it, assignees are left alone.
 * An existing issue's assignee is written only when the plan's primary person changed since the last save, so a reassignment
 * made in Jira is not undone by a plan that never touched it.
 * Returns { create: [{ tmp, name, milestone, assignee?, description? }], update: [{ id, key, start, due, property, name?, assignee? }], linkAdd: [{ from, to }], linkRemove: [{ jiraId }] }.
 */
export function changes(loaded, plan, result, { accountOf } = {}) {
  const create = [], update = [], inPlan = new Set(plan.tasks.map(t => t.id));
  for (const t of plan.tasks) {
    if (t.external) continue; // other projects' issues are read, never written
    const primary = primaryOf(t.assignments), account = accountOf && primary ? accountOf(primary) ?? null : null;
    if (t.id.startsWith('new:')) {
      create.push({ tmp: t.id, name: t.name, milestone: !!t.milestone, ...(account ? { assignee: account } : {}), ...(t.description ? { description: String(t.description).slice(0, MAX_DESCRIPTION) } : {}) });
      continue;
    }
    const row = result.byId.get(t.id), pub = t.excluded ? null : publishedOf(t, row, plan.calendar.dayMinutes);
    const property = { ...propertyOf(t, plan.links, inPlan), ...(pub ? { pub } : {}) };
    // Excluded and finished issues keep the dates they have in Jira.
    const keep = t.excluded || t.done || !row, start = keep ? t.jira?.start ?? null : row.startDate, due = keep ? t.jira?.due ?? null : row.finishDate;
    const datesChanged = start !== (t.jira?.start ?? null) || due !== (t.jira?.due ?? null), renamed = t.name !== t.jira?.summary;
    // A task created by this save got its assignee with the create (it has no saved property yet).
    const reassigned = accountOf && !(t.jira?.created && !t.saved) && primary !== primaryOf(t.saved?.assignments);
    if (datesChanged || renamed || canonical(property) !== canonical(t.saved)) update.push({ id: t.id, key: t.key, start, due, property, ...(renamed ? { name: t.name } : {}), ...(reassigned ? { assignee: account } : {}) });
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
    tasks: plan.tasks.map(t => (ids[t.id] || ids[t.parent] ? { ...t, id: r(t.id), key: t.key ?? ids[t.id + ':key'], parent: t.parent == null ? t.parent : r(t.parent), jira: t.jira ?? { start: null, due: null, summary: t.name, created: true }, saved: t.saved ?? null } : t)),
    links: plan.links.map(l => (ids[l.from] || ids[l.to] ? { ...l, from: r(l.from), to: r(l.to) } : l))
  };
}

/** After Jira accepted these updates and links: remember what Jira now holds, so they no longer count as changes. */
export function markSaved(plan, updated, linksAdded) {
  const byId = new Map(updated.map(u => [u.id, u])), added = new Map(linksAdded.map(l => [l.from + '>' + l.to, l.jiraId]));
  return {
    ...plan,
    tasks: plan.tasks.map(t => { const u = byId.get(t.id); return u ? { ...t, jira: { ...t.jira, start: u.start, due: u.due, summary: u.name ?? t.jira?.summary }, saved: u.property } : t; }),
    links: plan.links.map(l => (!l.jiraId && added.has(l.from + '>' + l.to) ? { ...l, jiraId: added.get(l.from + '>' + l.to) } : l))
  };
}

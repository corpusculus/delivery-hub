// Maps Jira issues to Delivery Hub Teams tasks using the task types' match rules.
import { estimate, multiplier, toSlots } from './estimate.js';

const list = s => String(s || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);

export function issueFields(settings) {
  const g = settings.general;
  return ['summary', 'project', 'issuetype', 'components', 'labels', 'assignee', 'timeoriginalestimate', 'issuelinks', 'timespent', 'resolutiondate', 'duedate', 'priority', 'created', ...splitFields(settings), g.storyPointsField, g.teamDateField].filter(Boolean);
}

/** Custom fields that split a shared Jira project, tell task types apart or switch on factors; they must be read with each issue. */
export const splitFields = settings => [...new Set([...(settings.projects ?? []).map(p => p.splitField), ...(settings.types ?? []).map(t => t.field), ...(settings.factors ?? []).map(f => f.field)].filter(Boolean))];
/** Whether issues of this Jira work type are ignored: records kept in Jira, not work to plan. */
export const ignored = (settings, workType) => list(settings.general.ignoredWorkTypes).includes(String(workType ?? '').toLowerCase());

/**
 * An issue's values in a field: components (no field id), or a custom field
 * (select, multi-select, cascading select, text or number).
 */
export function matchValues(fields, id) {
  return [].concat(fields?.[id || 'components'] ?? []).flatMap(v => (v && typeof v === 'object' ? [v.name ?? v.value, v.child?.value] : [v])).filter(v => v != null && v !== '').map(String);
}

/**
 * The planning project an issue of a connected Jira project belongs to. Several planning projects can share one Jira project,
 * split by Jira component or by a field of their choosing: the first whose values the issue has, else the one without values (the rest).
 * A project with `splitType` reads its values only on issues of that Jira work type (a field that only that work type has).
 * The values are kept in `components` (its name from when only components could split).
 */
export function projectOf(settings, fields) {
  const same = settings.projects.map((p, i) => ({ p, i })).filter(({ p }) => p.jiraKey && p.jiraKey === fields?.project?.key && !p.archived);
  const workType = String(fields?.issuetype?.name ?? '').toLowerCase();
  return (same.find(({ p }) => {
    if (p.splitType && p.splitType.toLowerCase() !== workType) return false;
    const has = matchValues(fields, p.splitField).map(v => v.toLowerCase());
    return list(p.components).some(c => has.includes(c));
  }) ?? same.find(({ p }) => !list(p.components).length))?.i;
}

/** Ids of the complexity factors an issue switches on: by Jira label, or by a value of the factor's field (e.g. a System field). */
export function issueFactors(settings, fields) {
  const labels = (fields?.labels || []).map(l => String(l).toLowerCase());
  return (settings.factors ?? []).filter(f => (f.label && labels.includes(f.label.toLowerCase()))
    || (f.field && list(f.fieldValues).some(v => matchValues(fields, f.field).map(x => x.toLowerCase()).includes(v)))).map(f => f.id);
}

/** Index of the task type a Jira work type is planned as, by its work-type rule; -1 when none. */
export const workTypeOf = (types, name) => types.findIndex(t => !t.archived && list(t.issueTypes).includes(String(name).toLowerCase()));

/** Task types with Jira work type `name` planned as type `to` (-1: not planned). It leaves every other type's work-type rule. */
export function assignWorkType(types, name, to) {
  const lc = String(name).toLowerCase();
  return types.map((t, i) => {
    const rest = String(t.issueTypes || '').split(',').map(x => x.trim()).filter(x => x && x.toLowerCase() !== lc);
    return { ...t, issueTypes: (i === to ? [...rest, name] : rest).join(', ') };
  });
}

/** The task type for issues no rule matches: the first type without rules ("Custom activity" by default), or -1. */
export const fallbackType = types => types.findIndex(t => !t.archived && !list(t.issueTypes).length && !list(t.labels).length && !list(t.components).length && !(t.field && list(t.fieldValues).length));

/** Index of the first task type whose rules all match, or -1. A type without rules takes Jira issues only as the fallback (see fallbackType). */
export function matchType(fields, types) {
  const it = String(fields.issuetype?.name || '').toLowerCase();
  const labels = (fields.labels || []).map(l => l.toLowerCase());
  const comps = (fields.components || []).map(c => String(c.name).toLowerCase());
  return types.findIndex(t => {
    if (t.archived) return false;
    const its = list(t.issueTypes), ls = list(t.labels), cs = list(t.components), fv = t.field ? list(t.fieldValues) : [];
    if (!its.length && !ls.length && !cs.length && !fv.length) return false;
    const has = fv.length ? matchValues(fields, t.field).map(v => v.toLowerCase()) : [];
    return (!its.length || its.includes(it)) && (!ls.length || ls.some(l => labels.includes(l))) && (!cs.length || cs.some(c => comps.includes(c))) && (!fv.length || fv.some(v => has.includes(v)));
  });
}

function systemOf(fields, type, settings) {
  const comps = (fields.components || []).map(c => String(c.name).toLowerCase());
  const byComponent = settings.systems.findIndex(s => comps.includes(s.toLowerCase()));
  return byComponent >= 0 ? byComponent : settings.types[type].system;
}

// The scheduler gives work nobody has the skill for to the lead and backup, so an issue only needs one of them.
const staffed = (settings, p) => [settings.projects[p].lead, settings.projects[p].back].some(w => w != null && settings.people[w] && !settings.people[w].archived);

/** issues: [{ p, issue }]. Returns { tasks, unmapped }. Tasks carry no rank; the caller merges them into the plan. */
export function mapIssues(issues, settings, completed, todayIso) {
  const tasks = [], unmapped = [], g = settings.general, linkType = (g.blockLinkType || 'Blocks').toLowerCase();
  const person = accountId => settings.people.findIndex(x => x.accountId && x.accountId === accountId && !x.archived);
  for (const { p, issue } of issues) {
    const f = issue.fields || {}, base = { key: issue.key, summary: String(f.summary || '').slice(0, 120), project: settings.projects[p].name };
    if (ignored(settings, f.issuetype?.name)) continue;
    const matched = matchType(f, settings.types), type = matched >= 0 ? matched : fallbackType(settings.types);
    if (type < 0) { unmapped.push({ ...base, reason: 'No task type matches work type “' + (f.issuetype?.name || '?') + '”.' }); continue; }
    if (!staffed(settings, p)) { unmapped.push({ ...base, reason: base.project + ' has no lead or backup.' }); continue; }
    const s = systemOf(f, type, settings);
    const factors = issueFactors(settings, f);
    const est = estimate(settings, { type, p, s, factors, originalEstimateSec: f.timeoriginalestimate, storyPoints: Number(f[g.storyPointsField]) || 0 }, completed, todayIso);
    const blockers = (f.issuelinks || []).filter(l => l.type?.name?.toLowerCase() === linkType && l.inwardIssue).map(l => 'jira-' + l.inwardIssue.id);
    const labels = (f.labels ?? []).map(l => String(l).toLowerCase()), src = (settings.sources ?? []).find(x => labels.includes(x.label))?.name;
    const prefer = f.assignee ? person(f.assignee.accountId) : -1, asked = String(f.duedate ?? '').slice(0, 10), promised = g.teamDateField ? String(f[g.teamDateField] ?? '').slice(0, 10) : '';
    const priority = String(f.priority?.name ?? '').trim().slice(0, 40), created = String(f.created ?? '').slice(0, 10);
    const troubleshooting = /^(bug|incident)$/i.test(f.issuetype?.name ?? '');
    tasks.push({
      id: 'jira-' + issue.id, key: issue.key, name: base.summary || issue.key, p, s, type, factors,
      work: Math.max(1, toSlots(est.hours, g.slotHours)), buffer: toSlots(est.buffer, g.slotHours), source: est.source,
      deps: blockers, ready: 0, assignee: f.assignee ? { id: f.assignee.accountId, name: f.assignee.displayName } : null, ...(prefer >= 0 ? { prefer } : {}),
      ...(priority ? { priority } : {}), ...(/^\d{4}-\d{2}-\d{2}$/.test(created) && Number.isFinite(Date.parse(created)) ? { created } : {}),
      ...(troubleshooting ? { troubleshooting } : {}),
      ...(asked ? { asked } : {}), ...(promised ? { promised } : {}), ...(src ? { src } : {})
    });
  }
  return { tasks, unmapped };
}

/** Finished Jira issues with logged time become history records for the estimator. */
export function historyFromIssues(issues, settings) {
  const out = [];
  for (const { p, issue } of issues) {
    // Typed as planning types them, so history counts for the tasks it estimates.
    const f = issue.fields || {}, matched = matchType(f, settings.types), type = matched >= 0 ? matched : fallbackType(settings.types);
    if (type < 0 || ignored(settings, f.issuetype?.name) || !(f.timespent > 0) || !f.resolutiondate) continue;
    const s = systemOf(f, type, settings);
    out.push({ id: 'jira-' + issue.id, type, p, s, hours: f.timespent / 3600, mult: multiplier(settings, p, s, issueFactors(settings, f)).value, at: f.resolutiondate.slice(0, 10), source: 'jira' });
  }
  return out;
}

/** Merge a fresh Jira mapping into the plan, keeping everything Delivery Hub Teams recorded about each issue. */
export function mergeTasks(state, mapped) {
  const prev = new Map(state.tasks.map(t => [t.id, t])), ids = new Set(mapped.map(t => t.id));
  let rank = Math.max(0, ...state.tasks.map(t => t.rank)) + 1;
  const keep = ['started', 'wait', 'history', 'actual', 'revised', 'firstStart', 'ready', 'rank'];
  const tasks = mapped.map(t => {
    const old = prev.get(t.id);
    if (!old) return { ...t, rank: rank++ };
    const merged = { ...t };
    for (const k of keep) if (old[k] !== undefined) merged[k] = old[k];
    if (old.manual) Object.assign(merged, { work: old.work, buffer: old.buffer, manual: true, source: old.source });
    return merged;
  });
  // Keep tasks added in Delivery Hub Teams, and Jira tasks that left the filter while work is recorded on them.
  for (const old of state.tasks) {
    if (ids.has(old.id)) continue;
    const isJira = old.id.startsWith('jira-');
    if (!isJira || ((old.started || old.history?.length) && old.actual == null)) tasks.push(isJira ? { ...old, gone: true } : old);
  }
  const all = new Set(tasks.map(t => t.id));
  for (const t of tasks) t.deps = (t.deps ?? []).filter(id => all.has(id));
  return { ...state, tasks, fixed: state.fixed.filter(f => all.has(f.taskId)) };
}

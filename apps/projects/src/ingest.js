// Data from tools Jira cannot reach (a disconnected TFS, a time-charging tool), pushed to the app's web trigger or uploaded in the planner.
// Work items set the progress of the Jira issue they name. Charged hours become Jira worklogs written by the app (Jira Cloud logs time
// only as the caller), with the person who charged them kept in a worklog property so costs still go to them.
import { UserError } from './errors.js';
import { PROPERTY } from './jira-map.js';
import { text } from './org.js';

// Each record costs at least one Jira call, one after another, inside a 25 s resolver call.
export const MAX_RECORDS = 50, MAX_WORK_ITEMS = 1000;
const KEY = /^[A-Z][A-Z0-9_]+-\d+$/, ISO = /^\d{4}-\d{2}-\d{2}$/;
const DONE = /^(done|closed|resolved|completed|removed)$/i, NEW = /^(new|to do|proposed|open)$/i;
const num = v => (v === '' || v == null ? null : Number(String(v).replace(',', '.')));
const group = (list, by) => { const m = new Map(); for (const x of list) m.set(by(x), [...(m.get(by(x)) ?? []), x]); return m; };

const fail = m => { throw new UserError(m); };
const issueKey = (r, what) => { const k = text(r?.issue, 40).toUpperCase(); if (!KEY.test(k)) fail(what + ': "' + k + '" is not a Jira key like KAN-12.'); return k; };

/** Checked copy of one row of charged hours (`i` from 0): { issue, person, date, hours, ref, note }. */
export function checkHours(r, i) {
  const h = num(r?.hours), date = text(r?.date, 10), what = 'Hours row ' + (i + 1);
  if (!(h > 0 && h <= 24)) fail(what + ': hours are more than 0 and at most 24.');
  if (!ISO.test(date) || Number.isNaN(Date.parse(date))) fail(what + ': the date must be YYYY-MM-DD.');
  if (!text(r.person, 128)) fail(what + ': say who charged the hours.');
  return { issue: issueKey(r, what), person: text(r.person, 128), date, hours: h, ref: text(r.ref, 80), note: text(r.note, 300) };
}

/** Checked rows without their own ref are one worklog per person, day and issue: their hours are added up. Run it over all rows before splitting them into requests. */
export function mergeHours(hours) {
  const merged = new Map();
  for (const r of hours) {
    const ref = r.ref || r.person.toLowerCase() + '|' + r.date, k = r.issue + '|' + ref, m = merged.get(k);
    merged.set(k, m && !r.ref ? { ...m, hours: m.hours + r.hours } : { ...r, ref });
  }
  return [...merged.values()];
}

/** Checked copy of an import: { source, workItems: [{ issue, id, state, progress, completed, remaining }], hours: [{ issue, person, date, hours, ref, note }] }. */
export function checkPayload(p) {
  if (!p || typeof p !== 'object') fail('Send a JSON object with "workItems" and/or "hours".');
  const items = Array.isArray(p.workItems) ? p.workItems : [], hours = Array.isArray(p.hours) ? p.hours : [];
  if (!items.length && !hours.length) fail('Nothing to import: "workItems" and "hours" are both empty.');
  // An issue's progress is the average of its work items in one request, so they travel together and count once (one edit per issue).
  const issues = new Set(items.map(r => text(r?.issue, 40).toUpperCase())).size;
  if (items.length > MAX_WORK_ITEMS || issues + hours.length > MAX_RECORDS) fail('Send at most ' + MAX_RECORDS + ' issues (all work items of an issue count once) or rows of hours, and at most ' + MAX_WORK_ITEMS + ' work items, at a time.');
  return {
    source: text(p.source, 40) || 'import',
    workItems: items.map((r, i) => {
      const progress = num(r.progress), completed = num(r.completed), remaining = num(r.remaining), what = 'Work item ' + (i + 1);
      if (progress != null && !(progress >= 0 && progress <= 100)) fail(what + ': progress is 0 to 100.');
      if ([completed, remaining].some(v => v != null && !(v >= 0))) fail(what + ': completed and remaining work are zero or more.');
      return { issue: issueKey(r, what), id: text(r.id, 40), state: text(r.state, 40), progress, completed, remaining };
    }),
    hours: hours.map(checkHours)
  };
}

/** Work items split into requests: all items of an issue in the same one (its progress is their average), at most MAX_RECORDS issues each. */
export function workItemBatches(items) {
  const out = [];
  for (const g of group(items, r => String(r.issue ?? '').trim().toUpperCase()).values()) {
    const last = out.at(-1);
    if (last && last.issues < MAX_RECORDS && last.items.length + g.length <= MAX_WORK_ITEMS) { last.items.push(...g); last.issues++; } else out.push({ items: [...g], issues: 1 });
  }
  return out.map(b => b.items);
}

/** CSV rows (header first) → payload. A sheet with an "Hours" column is charged hours; one with State, Progress or Remaining is work items. */
export function payloadFromTable(rows, source = 'file') {
  const [head = [], ...records] = rows, h = head.map(c => String(c).trim().toLowerCase());
  const col = names => h.findIndex(c => names.includes(c)), at = (r, i) => (i < 0 ? '' : String(r[i] ?? '').trim());
  const issue = col(['issue', 'jira', 'jira key', 'key']);
  if (issue < 0) throw new UserError('The file needs an "Issue" column with Jira keys.');
  if (col(['hours', 'charged hours']) >= 0) {
    const [person, date, hours, ref, note] = [['person', 'name', 'user'], ['date'], ['hours', 'charged hours'], ['ref', 'id', 'entry'], ['note', 'comment', 'description']].map(col);
    return { source, hours: records.map(r => ({ issue: at(r, issue), person: at(r, person), date: at(r, date), hours: at(r, hours), ref: at(r, ref), note: at(r, note) })) };
  }
  const [id, state, progress, completed, remaining] = [['id', 'work item'], ['state', 'status'], ['progress', '% complete'], ['completed', 'completed work'], ['remaining', 'remaining work']].map(col);
  if (state < 0 && progress < 0 && remaining < 0) throw new UserError('The file needs an "Hours" column (charged hours) or a "State", "Progress" or "Remaining" column (work items).');
  return { source, workItems: records.map(r => ({ issue: at(r, issue), id: at(r, id), state: at(r, state), progress: at(r, progress), completed: at(r, completed), remaining: at(r, remaining) })) };
}

/** Progress of one Jira issue from its work items: each item's own progress, else 100 when done, else from its work, else 0 when new; then the average. */
export function progressOf(items) {
  const each = items.map(x => x.progress ?? (DONE.test(x.state) ? 100 : x.completed != null && x.remaining != null && x.completed + x.remaining > 0 ? (100 * x.completed) / (x.completed + x.remaining) : NEW.test(x.state) ? 0 : null)).filter(v => v != null);
  return each.length ? Math.round(each.reduce((a, b) => a + b, 0) / each.length) : null;
}

/** Bump a plan's revision: planners open on it must reload before they save over what was written to its issues. */
export async function bumpRev(store, projectId) {
  // Same claim as a save's beginSave: a save and an import never both take the same revision.
  const k = 'p:' + projectId + ':rev';
  for (let tries = 0; tries < 20; tries++) {
    const rev = ((await store.get(k)) ?? 0) + 1;
    if (await store.claim('p:' + projectId + ':rev-claim:' + rev)) { await store.set(k, rev); return rev; }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new UserError('Someone is saving this plan right now. Try again in a moment.');
}

/** Person text (resource id, Jira account id, name or email) → { id, name }; id is null when nobody matches. */
function people(jira, resources) {
  const cache = new Map();
  return text => {
    const q = text.toLowerCase();
    if (!cache.has(q)) cache.set(q, (async () => {
      const r = resources.find(x => [x.id, x.accountId, x.name].some(v => v && v.toLowerCase() === q));
      if (r) return { id: r.accountId ?? r.id, name: r.name };
      const users = await jira.users(text).catch(() => []);
      return users.length === 1 ? { id: users[0].accountId, name: users[0].displayName } : { id: null, name: text };
    })());
    return cache.get(q);
  };
}

/**
 * Apply an import. `projectId` limits it to one project (uploads from the planner); the web trigger passes null.
 * Re-sending the same data changes nothing: worklogs are matched by source and ref (or person and day when there is no ref).
 */
export async function importExternal({ jira, store, resources, payload, projectId = null }) {
  const p = checkPayload(payload), out = { progress: { updated: 0, unchanged: 0 }, hours: { created: 0, updated: 0, unchanged: 0 }, skipped: [] };
  const skip = (what, why) => { if (out.skipped.length < 200) out.skipped.push(what + ': ' + why); };
  const keys = [...new Set([...p.workItems, ...p.hours].map(r => r.issue))];
  const byKey = new Map((await jira.issuesByKey(keys)).filter(i => !projectId || String(i.fields?.project?.id) === String(projectId)).map(i => [i.key, i]));
  for (const k of keys) if (!byKey.has(k)) skip(k, projectId ? 'not an issue of this project' : 'no such issue, or the app cannot see it');

  const touched = new Set();
  for (const [k, items] of group(p.workItems, r => r.issue)) {
    const issue = byKey.get(k), pct = issue && progressOf(items), prop = issue?.properties?.[PROPERTY];
    if (!issue) continue;
    if (pct == null) { skip(k, 'state "' + items[0].state + '" says nothing about progress; send progress or completed and remaining work'); continue; }
    if (!prop) { skip(k, 'not in a saved plan yet'); continue; }
    if ((prop.progress ?? 0) === pct) { out.progress.unchanged++; continue; }
    // Before the edit, so a call cut short after it still makes open planners reload.
    const project = String(issue.fields.project.id);
    if (!touched.has(project)) { await bumpRev(store, project); touched.add(project); }
    await jira.editIssue(String(issue.id), { properties: [{ key: PROPERTY, value: { ...prop, progress: pct } }] });
    out.progress.updated++;
  }

  const who = people(jira, resources);
  for (const [k, recs] of group(mergeHours(p.hours.filter(r => byKey.has(r.issue))), r => r.issue)) {
    const issue = byKey.get(k), existing = new Map();
    for (const w of await jira.worklogs(String(issue.id))) { const v = w.properties?.find(x => x.key === PROPERTY)?.value; if (v?.ref) existing.set(v.source + '|' + v.ref, w); }
    for (const r of recs) {
      const person = await who(r.person);
      if (!person.id) skip(k + ' ' + r.person, 'person not found in the resource directory or Jira; the hours are logged without a cost rate');
      const body = { started: r.date + 'T09:00:00.000+0000', timeSpentSeconds: Math.round(r.hours * 3600),
        comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: person.name + ': ' + r.hours + ' h charged in ' + p.source + (r.note ? ' · ' + r.note : '') }] }] },
        properties: [{ key: PROPERTY, value: { person: person.id, name: person.name, ref: r.ref, source: p.source } }] };
      const old = existing.get(p.source + '|' + r.ref);
      if (!old) { await jira.addWorklog(String(issue.id), body); out.hours.created++; }
      else if (old.timeSpentSeconds === body.timeSpentSeconds && String(old.started).slice(0, 10) === r.date) out.hours.unchanged++;
      else { await jira.updateWorklog(String(issue.id), String(old.id), body); out.hours.updated++; }
    }
  }
  return out;
}

// Imported outlines (MS Project XML, CSV) → one undoable batch command adding new tasks; JSON backup → restore command.
import { FIELDS } from '../scheduler/commands.js';
import { workOf } from '../scheduler/effort.js';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `parsed` = { tasks: [{ ref, level, name, duration, milestone, mode, start, snet, deadline, progress }], links: [{ from, to, type, lag }] } (refs are the file's ids).
 * New tasks go to the end of the plan, keeping the file's hierarchy. Returns { cmd, count, links, dropped, ids: Map(ref → new task id) }.
 */
export function importCommand(parsed, plan, place = null) {
  // Top-level tasks go at the end of the plan, or between two orders under a parent (pasting below a selected task).
  const top = Math.max(0, ...plan.tasks.filter(t => t.parent == null).map(t => t.order ?? 0)) + 1, n = parsed.tasks.filter(t => t.level <= 1).length;
  const topOrder = k => (place ? place.from + ((k + 1) * (place.to - place.from)) / (n + 1) : top + k);
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5), idOf = new Map(), stack = [], cmds = [];
  let k = 0;
  parsed.tasks.forEach((t, i) => {
    const id = 'new:' + stamp + ':' + i;
    idOf.set(t.ref, id);
    stack.length = Math.max(0, Math.min(stack.length, t.level - 1));
    const parent = stack.at(-1) ?? place?.parent ?? null;
    stack.push(id);
    const task = { id, name: String(t.name || 'Task').slice(0, 255), parent, order: stack.length > 1 ? i : topOrder(k++), duration: Math.max(0, Math.round(t.milestone ? 0 : t.duration || 0)), milestone: !!t.milestone, mode: t.mode === 'manual' && ISO.test(t.start ?? '') ? 'manual' : 'auto', progress: t.progress || 0 };
    if (task.mode === 'manual') task.start = t.start;
    if (ISO.test(t.snet ?? '')) task.snet = t.snet;
    if (ISO.test(t.deadline ?? '')) task.deadline = t.deadline;
    // Copied tasks keep their planning details (the add command validates nothing here; the fields are the planner's own).
    for (const f of ['constraint', 'description', 'assignments', 'costs', 'taskType', 'effortDriven', 'work', 'priority', 'range', 'splits']) if (t[f] !== undefined) task[f] = structuredClone(t[f]);
    cmds.push({ kind: 'add', task });
  });
  // Parents in the file are summaries: only links between leaf tasks are scheduled.
  const parents = new Set(cmds.map(c => c.task.parent).filter(Boolean));
  let dropped = 0;
  for (const l of parsed.links) {
    const from = idOf.get(l.from), to = idOf.get(l.to);
    if (!from || !to || parents.has(from) || parents.has(to)) { dropped++; continue; }
    cmds.push({ kind: 'link', from, to, type: l.type, lag: l.lag });
  }
  return { cmd: { kind: 'batch', cmds }, count: parsed.tasks.length, links: parsed.links.length - dropped, dropped, ids: idOf };
}

/**
 * Update the plan from a file whose tasks carry Jira keys (an MS Project file exported from here and edited).
 * Tasks with a key in this plan are updated (fields, place in the outline, links between file tasks); tasks without a key are added.
 * Plan tasks missing from the file are left alone and listed. Keys are the only match: names repeat too often.
 * Returns { cmd, ids, updated, unchanged, added, moved, links: { added, changed, removed }, missing: [names], notes: [text] }.
 */
export function updateCommand(parsed, plan, { allowCreate = true } = {}) {
  const byKey = new Map(plan.tasks.filter(t => t.key && !t.external).map(t => [t.key, t])), byId = new Map(plan.tasks.map(t => [t.id, t]));
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ids = new Map(), notes = [], used = new Set();
  // ---- which task each file row is, and where it belongs ----
  const rows = [], stack = [];
  let unknown = 0;
  parsed.tasks.forEach((t, i) => {
    const match = t.key && !used.has(t.key) ? byKey.get(t.key) : null;
    if (!match && !allowCreate) throw new Error('A reviewed issue is no longer in the plan or was chosen twice. Review the matches again.');
    if (t.key && !match && !used.has(t.key)) { unknown++; return; } // a key that is not in this plan: never guess
    if (match) used.add(t.key); // a second row with the same key was copied in Project: a new task
    const id = match?.id ?? 'new:' + stamp + ':' + i;
    ids.set(t.ref, id);
    stack.length = Math.max(0, Math.min(stack.length, t.level - 1));
    rows.push({ t, id, old: match ?? null, parent: stack.at(-1) ?? null });
    stack.push(id);
  });
  if (unknown) notes.push(unknown + ' × tasks with a Jira key that is not in this plan (another project, or outside the plan\'s filter): skipped so no issue is duplicated; their subtasks move up a level');
  const inFile = new Set(rows.map(r => r.id));
  // Final parents: the file's for its tasks, the current one for the rest. A task with children is a summary.
  const summaries = new Set([...rows.map(r => r.parent), ...plan.tasks.filter(t => !inFile.has(t.id)).map(t => t.parent)].filter(Boolean));

  // ---- orders: within each parent, the file's sequence, reusing the slots its tasks already hold there ----
  const order = new Map(), groups = Map.groupBy(rows, r => r.parent ?? '');
  for (const [p, list] of groups) {
    const parent = p || null, kids = plan.tasks.filter(t => (t.parent ?? null) === parent);
    const slots = list.filter(r => r.old && (r.old.parent ?? null) === parent).map(r => r.old.order ?? 0).sort((a, b) => a - b);
    let next = Math.max(0, ...kids.map(t => t.order ?? 0), ...slots) + 1;
    while (slots.length < list.length) slots.push(next++);
    list.forEach((r, k) => order.set(r.id, slots[k]));
  }

  // ---- links: unlink first (a task becoming a summary must lose its links), then structure, fields, new links ----
  const want = new Map();
  for (const l of parsed.links) {
    const from = ids.get(l.from), to = ids.get(l.to);
    if (from && to && !summaries.has(from) && !summaries.has(to)) want.set(from + '>' + to, { from, to, type: l.type, lag: l.lag });
  }
  const cmds = [], links = { added: 0, changed: 0, removed: 0 };
  for (const l of plan.links) {
    const k = l.from + '>' + l.to, both = inFile.has(l.from) && inFile.has(l.to);
    if ((both && !want.has(k)) || ((inFile.has(l.from) || inFile.has(l.to)) && (summaries.has(l.from) || summaries.has(l.to)))) { cmds.push({ kind: 'unlink', from: l.from, to: l.to }); links.removed++; }
  }
  let added = 0, moved = 0, updated = 0, unchanged = 0;
  for (const r of rows) { // file order: a parent is placed before its children
    const { t, id, old, parent } = r;
    if (!old) {
      const task = { id, name: String(t.name || 'Task').slice(0, 255), parent, order: order.get(id), duration: Math.max(0, Math.round(t.milestone ? 0 : t.duration || 0)), milestone: !!t.milestone, mode: t.mode === 'manual' && ISO.test(t.start ?? '') ? 'manual' : 'auto', progress: t.progress || 0 };
      if (task.mode === 'manual') task.start = t.start;
      for (const f of ['snet', 'deadline']) if (ISO.test(t[f] ?? '')) task[f] = t[f];
      for (const f of ['constraint', 'description', 'assignments', 'costs', 'taskType', 'effortDriven', 'work', 'priority']) if (t[f] !== undefined) task[f] = structuredClone(t[f]);
      cmds.push({ kind: 'add', task }); added++;
      continue;
    }
    if ((old.parent ?? null) !== parent || (old.order ?? 0) !== order.get(id)) { cmds.push({ kind: 'move', id, parent, order: order.get(id) }); if ((old.parent ?? null) !== parent) moved++; }
    const patch = fieldPatch(old, t, summaries.has(id), notes);
    if (Object.keys(patch).length) { cmds.push({ kind: 'patch', id, patch }); updated++; } else unchanged++;
  }
  for (const l of want.values()) {
    const have = plan.links.find(x => x.from === l.from && x.to === l.to && !summaries.has(x.from) && !summaries.has(x.to));
    if (have && have.type === l.type && (have.lag ?? 0) === l.lag) continue;
    cmds.push({ kind: 'link', ...l }); have ? links.changed++ : links.added++;
  }
  const missing = plan.tasks.filter(t => !inFile.has(t.id) && !t.excluded && !t.external).map(t => (t.key ? t.key + ' ' : '') + t.name);
  return { cmd: { kind: 'batch', cmds }, ids, updated, unchanged, added, moved, links, missing, notes: [...new Set(notes)] };
}

/** The fields of plan task `old` that the file row `t` changes. Summaries take dates, work and cost from their subtasks. */
function fieldPatch(old, t, summary, notes) {
  const patch = {}, same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const set = (f, v, now = old[f]) => { if (!same(v, now)) patch[f] = v ?? null; };
  set('name', String(t.name || old.name).slice(0, 255));
  if (!old.done) set('progress', t.progress || 0, old.progress || 0); // done comes from the Jira status
  set('deadline', ISO.test(t.deadline ?? '') ? t.deadline : null);
  set('priority', t.priority ?? 500, old.priority ?? 500);
  const constraint = c => (c.constraint?.type && c.constraint.type !== 'ASAP' ? c.constraint : c.snet ? { type: 'SNET', date: c.snet } : null);
  if (!same(constraint(t), constraint(old))) { patch.snet = t.snet ?? null; patch.constraint = t.constraint ?? null; }
  if (summary) return patch;
  set('milestone', !!t.milestone, !!old.milestone);
  if (!old.splits?.length) set('duration', Math.max(0, Math.round(t.milestone ? 0 : t.duration || 0))); // the file's duration of a split task includes its pauses
  const mode = t.mode === 'manual' && ISO.test(t.start ?? '') ? 'manual' : 'auto';
  set('mode', mode, old.mode ?? 'auto');
  if (mode === 'manual') set('start', t.start);
  set('taskType', t.taskType ?? 'fixed-units', old.taskType ?? 'fixed-units');
  set('effortDriven', !!t.effortDriven, !!old.effortDriven);
  // MS Project has no roles: people already on the task keep theirs, and the same people and units are no change.
  const roleOf = new Map((old.assignments ?? []).map(a => [a.resource, a.role])), mine = (t.assignments ?? []).map(a => ({ ...a, role: roleOf.get(a.resource) ?? 'contributor' }));
  if (mine.length && !mine.some(a => a.role === 'primary')) mine[0].role = 'primary';
  const people = list => JSON.stringify((list ?? []).map(a => [a.resource, a.units]).sort());
  if (people(mine) !== people(old.assignments)) patch.assignments = mine;
  set('work', t.work ?? 0, old.work ?? workOf(old));
  // The export sums a task's cost items into one fixed cost: the items stay unless the total changed.
  const total = list => Math.round((list ?? []).reduce((a, c) => a + (c.amount ?? 0), 0) * 100);
  if (total(t.costs) !== total(old.costs)) { patch.costs = t.costs ?? []; notes.push('tasks whose cost changed: their cost items are replaced by the file\'s'); }
  return patch;
}

/**
 * The file's people (placeholders `file:<name>`) → the resources chosen for them: `map` = { name: resource id | null }.
 * Unchosen names stay placeholders; two names given the same person become one assignment (units added). The first stays primary.
 */
export function mapPeople(parsed, map) {
  const tasks = parsed.tasks.map(t => {
    if (!t.assignments) return t;
    const out = [];
    for (const a of t.assignments) {
      const resource = (a.resource.startsWith('file:') && map[a.resource.slice(5)]) || a.resource, same = out.find(x => x.resource === resource);
      if (same) same.units = Math.min(1000, same.units + a.units);
      else out.push({ ...a, resource });
    }
    return { ...t, assignments: out.map((a, i) => ({ ...a, role: i ? 'contributor' : 'primary' })) };
  });
  return { ...parsed, tasks };
}

/**
 * Re-importing a file into issues that already exist: the Jira key the user confirmed for each file row (`keys`, '' = skip).
 * Only confirmed rows stay, and a row whose parent was skipped is skipped too, so nothing moves under a guess.
 * Returns the outline with those tasks keyed, ready for updateCommand(…, { allowCreate: false }).
 */
export function reviewedUpdate(parsed, plan, keys) {
  const available = new Set(plan.tasks.filter(t => t.key && !t.external).map(t => t.key));
  const used = new Set(), stack = [], tasks = [], kept = new Set();
  for (const [i, t] of parsed.tasks.entries()) {
    stack.length = Math.max(0, Math.min(stack.length, t.level - 1));
    const key = String(keys[i] ?? '').trim().toUpperCase();
    if (key && !available.has(key)) throw new Error('Jira issue ' + key + ' is not in this plan.');
    if (key && used.has(key)) throw new Error('Jira issue ' + key + ' is chosen more than once.');
    if (key) used.add(key);
    const keep = !!key && stack.every(Boolean);
    stack.push(keep);
    if (keep) { tasks.push({ ...t, key }); kept.add(t.ref); }
  }
  const left = parsed.tasks.length - tasks.length;
  return { ...parsed, tasks, links: parsed.links.filter(l => kept.has(l.from) && kept.has(l.to)),
    skipped: [...parsed.skipped, ...(left ? [left + ' × tasks without a confirmed issue (or under a parent without one): not updated'] : [])] };
}

/** The Jira key to suggest for each file row: its own key when it is in the plan, else the one issue with exactly its name (names used once on both sides). */
export function suggestedIssueKeys(parsed, plan) {
  const existing = plan.tasks.filter(t => t.key && !t.external), keys = new Set(existing.map(t => t.key)), norm = s => String(s ?? '').trim().toLowerCase();
  const names = Map.groupBy(existing, t => norm(t.name)), inFile = Map.groupBy(parsed.tasks, t => norm(t.name));
  return parsed.tasks.map(t => {
    if (t.key) return keys.has(t.key) ? t.key : '';
    const same = names.get(norm(t.name)) ?? [];
    return same.length === 1 && inFile.get(norm(t.name)).length === 1 ? same[0].key : '';
  });
}

/**
 * Who each name in a file most likely is: `saved` (this project's earlier choices, kept while that person is still offered),
 * else a person named the same (any case), else a resource whose id is the name (an export without names). Returns { name: id | null }.
 */
export function autoMap(names, people, saved = {}) {
  const ids = new Set(people.map(p => p.id)), byName = new Map(people.map(p => [String(p.name).trim().toLowerCase(), p.id]));
  return Object.fromEntries(names.map(n => [n, (ids.has(saved[n]) ? saved[n] : null) ?? byName.get(n.trim().toLowerCase()) ?? (ids.has(n) ? n : null)]));
}

export const BACKUP_FORMAT = 'pm-planner-backup';

export function backupOf(plan, settings) {
  return { format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), settings,
    tasks: plan.tasks.map(t => ({ id: t.id, key: t.key, parent: t.parent ?? null, order: t.order ?? 0, ...Object.fromEntries([...FIELDS].map(f => [f, t[f]])) })),
    links: plan.links.map(({ from, to, type, lag }) => ({ from, to, type, lag })) };
}

/** Restore a backup onto the issues it was taken from (matched by issue id). Returns { cmd, matched, missing }. */
export function restoreCommand(backup, plan) {
  if (backup?.format !== BACKUP_FORMAT) throw new Error('This is not a Delivery Hub Projects backup file.');
  const byId = new Map(plan.tasks.map(t => [t.id, t])), cmds = [];
  const known = backup.tasks.filter(t => byId.has(String(t.id)));
  // Links go first so a task can become a summary again (summaries cannot keep links).
  const want = new Set(backup.links.map(l => l.from + '>' + l.to));
  for (const l of plan.links) if (!want.has(l.from + '>' + l.to)) cmds.push({ kind: 'unlink', from: l.from, to: l.to });
  // A summary can only be excluded after its subtasks: exclusions go last, deepest first.
  const parentOf = new Map(backup.tasks.map(t => [String(t.id), t.parent == null ? null : String(t.parent)]));
  const depth = id => { let n = 0; for (let p = parentOf.get(id); p != null && n < parentOf.size; p = parentOf.get(p)) n++; return n; };
  const exclude = [];
  for (const b of known) {
    const t = byId.get(String(b.id));
    for (const f of FIELDS) {
      if (b[f] === undefined || JSON.stringify(b[f]) === JSON.stringify(t[f]) || (f === 'name' && !b[f])) continue;
      (f === 'excluded' && b[f] ? exclude : cmds).push({ kind: 'set', id: t.id, field: f, value: b[f] });
    }
    if ((b.parent ?? null) !== (t.parent ?? null) || b.order !== t.order) cmds.push({ kind: 'move', id: t.id, parent: b.parent != null && byId.has(String(b.parent)) ? String(b.parent) : null, order: b.order });
  }
  cmds.push(...exclude.sort((x, y) => depth(y.id) - depth(x.id)));
  for (const l of backup.links) if (byId.has(String(l.from)) && byId.has(String(l.to))) cmds.push({ kind: 'link', from: String(l.from), to: String(l.to), type: l.type, lag: l.lag });
  return { cmd: { kind: 'batch', cmds }, matched: known.length, missing: backup.tasks.length - known.length };
}

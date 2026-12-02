// Edit many tasks at once ("Edit selected…"): one undoable batch of the planner's own commands.
import { effortPatch } from './scheduler/effort.js';
import { outline } from './scheduler/schedule.js';

/**
 * `ids`: the selected tasks. `edit` (only what is set applies):
 *   people: { add: { resource, units }, replace: { from, to, all }, remove: resource } — `all` replaces in every task of the plan
 *   duration (minutes), snet ('YYYY-MM-DD', or null to clear), mode ('auto' | 'manual'), progress (0–100)
 *   deadline ('YYYY-MM-DD', or null to clear), priority (0–1000)
 *   parent: task id, or null for the top level (undefined: stay)
 *   link: true chains the selected leaf tasks in outline order (finish-to-start), skipping pairs already linked
 *   exclude: true takes the tasks out of the plan (with their subtasks): new tasks are removed, Jira issues excluded
 * Summaries take dates, people and progress from their subtasks: deadline, priority, moves and exclusion apply to them. `result` (the schedule) gives
 * tasks turned manual their current start. Returns { cmd, count } (count = tasks changed).
 */
export function bulkCommand(plan, ids, edit, result) {
  const byId = new Map(plan.tasks.map(t => [t.id, t])), summaries = new Set(plan.tasks.map(t => t.parent).filter(Boolean));
  const chosen = new Set(ids.filter(id => byId.has(id) && !byId.get(id).external)), patches = new Map(), touched = new Set();
  const { add, replace, remove } = edit.people ?? {};
  for (const t of plan.tasks) {
    if (t.external || summaries.has(t.id) || !(chosen.has(t.id) || replace?.all)) continue;
    let patch = {};
    let list = (t.assignments ?? []).map(a => ({ ...a }));
    if (replace?.from && replace.to && replace.from !== replace.to) {
      const from = list.find(a => a.resource === replace.from), to = list.find(a => a.resource === replace.to);
      if (from && to) { to.units = Math.min(1000, to.units + from.units); if (from.role === 'primary') to.role = 'primary'; list = list.filter(a => a !== from); }
      else if (from) from.resource = replace.to;
    }
    if (chosen.has(t.id)) {
      if (remove) list = list.filter(a => a.resource !== remove);
      if (add?.resource && !list.some(a => a.resource === add.resource)) list.push({ resource: add.resource, units: add.units ?? 100, role: list.length ? 'contributor' : 'primary' });
    }
    if (list.length && !list.some(a => a.role === 'primary')) list[0].role = 'primary';
    if (JSON.stringify(list) !== JSON.stringify(t.assignments ?? [])) patch = effortPatch(t, 'assignments', list);
    if (chosen.has(t.id)) {
      const now = { ...t, ...patch };
      if (Number.isFinite(edit.duration) && !t.milestone && edit.duration !== now.duration) patch = { ...patch, ...effortPatch(now, 'duration', Math.max(0, Math.round(edit.duration))) };
      if (edit.snet !== undefined && (edit.snet ?? undefined) !== t.snet) patch.snet = edit.snet ?? null;
      if (edit.mode && edit.mode !== (t.mode ?? 'auto')) {
        patch.mode = edit.mode;
        const start = t.start ?? result?.byId.get(t.id)?.startDate;
        if (edit.mode === 'manual' && start) patch.start = start;
        else if (edit.mode === 'manual') delete patch.mode; // not scheduled yet: no date to hold it to
      }
      if (Number.isFinite(edit.progress) && edit.progress !== (t.progress ?? 0)) patch.progress = Math.max(0, Math.min(100, Math.round(edit.progress)));
    }
    if (Object.keys(patch).length) { patches.set(t.id, patch); touched.add(t.id); }
  }
  // Deadline and priority suit summaries too.
  for (const id of chosen) {
    const t = byId.get(id), patch = { ...patches.get(id) };
    if (edit.deadline !== undefined && (edit.deadline ?? undefined) !== (t.deadline ?? undefined)) patch.deadline = edit.deadline ?? null;
    if (Number.isInteger(edit.priority) && edit.priority !== (t.priority ?? 500)) patch.priority = Math.max(0, Math.min(1000, edit.priority));
    if (Object.keys(patch).length) { patches.set(id, patch); touched.add(id); }
  }
  const cmds = [...patches].map(([id, patch]) => ({ kind: 'patch', id, patch }));
  const order = outline(plan.tasks.filter(t => !t.external)).map(r => r.task);
  if (edit.link) {
    const leaves = order.filter(t => chosen.has(t.id) && !summaries.has(t.id) && !t.excluded), linked = (a, b) => plan.links.some(l => (l.from === a && l.to === b) || (l.from === b && l.to === a));
    for (let i = 1; i < leaves.length; i++) if (!linked(leaves[i - 1].id, leaves[i].id)) { cmds.push({ kind: 'link', from: leaves[i - 1].id, to: leaves[i].id, type: 'FS', lag: 0 }); touched.add(leaves[i - 1].id).add(leaves[i].id); }
  }
  if (edit.parent !== undefined) {
    // A selected task whose parent is selected too moves with it. The new parent cannot move under itself.
    const parent = edit.parent ?? null, under = (id, anc) => { for (let p = byId.get(id)?.parent; p != null; p = byId.get(p)?.parent) if (p === anc) return true; return false; };
    const moving = plan.tasks.filter(t => chosen.has(t.id) && t.id !== parent && !(parent != null && under(parent, t.id)) && ![...chosen].some(a => a !== t.id && under(t.id, a)) && (t.parent ?? null) !== parent);
    let next = Math.max(0, ...plan.tasks.filter(t => (t.parent ?? null) === parent).map(t => t.order ?? 0));
    for (const t of order.filter(t => moving.includes(t))) { cmds.push({ kind: 'move', id: t.id, parent, order: ++next }); touched.add(t.id); }
  }
  if (edit.exclude) {
    // Subtasks go with their summary, deepest first (a summary is excluded after its subtasks).
    const out = new Set(), inside = id => { for (let p = byId.get(id)?.parent; p != null; p = byId.get(p)?.parent) if (chosen.has(p)) return true; return false; };
    for (const t of order) if ((chosen.has(t.id) || inside(t.id)) && !t.excluded) out.add(t);
    for (const t of [...out].reverse()) { cmds.push(t.id.startsWith('new:') ? { kind: 'remove', id: t.id } : { kind: 'set', id: t.id, field: 'excluded', value: true }); touched.add(t.id); }
  }
  return { cmd: { kind: 'batch', cmds }, count: touched.size };
}

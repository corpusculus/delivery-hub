// Edit many tasks at once ("Edit selected…"): one undoable batch of the planner's own commands.
import { effortPatch } from './scheduler/effort.js';

/**
 * `ids`: the selected tasks. `edit` (only what is set applies):
 *   people: { add: { resource, units }, replace: { from, to, all }, remove: resource } — `all` replaces in every task of the plan
 *   duration (minutes), snet ('YYYY-MM-DD', or null to clear), mode ('auto' | 'manual'), progress (0–100)
 *   parent: task id, or null for the top level (undefined: stay)
 * Summaries take dates, people and progress from their subtasks, so only moves apply to them. `result` (the schedule) gives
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
  const cmds = [...patches].map(([id, patch]) => ({ kind: 'patch', id, patch }));
  if (edit.parent !== undefined) {
    // A selected task whose parent is selected too moves with it. The new parent cannot move under itself.
    const parent = edit.parent ?? null, under = (id, anc) => { for (let p = byId.get(id)?.parent; p != null; p = byId.get(p)?.parent) if (p === anc) return true; return false; };
    const moving = plan.tasks.filter(t => chosen.has(t.id) && t.id !== parent && !(parent != null && under(parent, t.id)) && ![...chosen].some(a => a !== t.id && under(t.id, a)) && (t.parent ?? null) !== parent);
    let order = Math.max(0, ...plan.tasks.filter(t => (t.parent ?? null) === parent).map(t => t.order ?? 0));
    for (const t of moving.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) { cmds.push({ kind: 'move', id: t.id, parent, order: ++order }); touched.add(t.id); }
  }
  return { cmd: { kind: 'batch', cmds }, count: touched.size };
}

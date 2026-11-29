// Editing commands. Every edit is a command; applying one returns the new plan and the command that undoes it.
// Plans are treated as immutable: changed tasks and lists are copied, the rest is shared.
import { LINK_TYPES, findCycle, tree } from './schedule.js';

export class CommandError extends Error {}

export const FIELDS = new Set(['name', 'duration', 'milestone', 'mode', 'start', 'snet', 'deadline', 'progress', 'excluded',
  'constraint', 'taskType', 'effortDriven', 'work', 'assignments', 'splits', 'levelDelay', 'costs', 'budget', 'priority', 'gate', 'range']);
export const CONSTRAINTS = ['ASAP', 'ALAP', 'SNET', 'SNLT', 'FNET', 'FNLT', 'MSO', 'MFO'];
const num = v => Number.isFinite(v);
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Throws a CommandError when `v` is not a valid value of task field `field`. */
export function check(field, v) {
  const fail = msg => { throw new CommandError(msg); };
  if (field === 'name' && !String(v ?? '').trim()) fail('A task needs a name.');
  if (field === 'duration' && !(Number.isFinite(v) && v >= 0)) fail('Duration must be zero or more.');
  if (field === 'progress' && !(Number.isFinite(v) && v >= 0 && v <= 100)) fail('Progress is a percentage from 0 to 100.');
  if (field === 'mode' && !['auto', 'manual'].includes(v)) fail('Mode is automatic or manual.');
  const date = d => ISO.test(d ?? '') && !Number.isNaN(Date.parse(d));
  if (['start', 'snet', 'deadline'].includes(field) && v != null && !date(v)) fail('Enter a date as YYYY-MM-DD.');
  if (v == null) return;
  if (field === 'constraint' && !(CONSTRAINTS.includes(v.type) && (['ASAP', 'ALAP'].includes(v.type) || date(v.date)))) fail('A constraint needs a type and, except for ASAP/ALAP, a date.');
  if (field === 'taskType' && !['fixed-units', 'fixed-work', 'fixed-duration'].includes(v)) fail('Task type is fixed units, fixed work or fixed duration.');
  if (['work', 'levelDelay', 'budget'].includes(field) && !(num(v) && v >= 0)) fail('Enter zero or more.');
  if (field === 'priority' && !(Number.isInteger(v) && v >= 0 && v <= 1000)) fail('Priority is a whole number from 0 to 1000.');
  if (field === 'assignments' && !(Array.isArray(v) && v.every(a => a && typeof a.resource === 'string' && num(a.units) && a.units >= 0 && a.units <= 1000 && ['primary', 'backup', 'contributor'].includes(a.role ?? 'contributor')))) fail('Each assignment needs a resource, units from 0 to 1000% and a role.');
  if (field === 'assignments' && new Set(v.map(a => a.resource)).size !== v.length) fail('A resource is assigned once per task.');
  if (field === 'splits' && !(Array.isArray(v) && v.every(g => num(g.at) && g.at > 0 && num(g.gap) && g.gap > 0))) fail('A split needs the work done before it and the length of the pause.');
  if (field === 'costs' && !(Array.isArray(v) && v.every(c => c && String(c.name ?? '').trim() && num(c.amount) && ['fixed', 'material'].includes(c.kind) && (c.date == null || date(c.date))))) fail('Each cost needs a name, an amount and a kind (fixed or material).');
  if (field === 'gate' && !['pending', 'approved', 'rejected'].includes(v.status)) fail('A stage gate is pending, approved or rejected.');
  if (field === 'range' && !(num(v.low) && num(v.high) && v.low >= 0 && v.low <= 100 && v.high >= 100)) fail('The optimistic duration is up to 100% and the pessimistic at least 100%.');
}

const isAncestor = (tasks, a, b) => { // is a an ancestor of (or equal to) b?
  const byId = new Map(tasks.map(t => [t.id, t]));
  for (let x = byId.get(b), n = 0; x && n <= tasks.length; x = byId.get(x.parent), n++) if (x.id === a) return true;
  return false;
};

/** Apply one command. Returns { plan, undo }. Throws CommandError when the edit is not allowed. */
export function apply(plan, cmd) {
  const task = id => plan.tasks.find(t => t.id === id) ?? (() => { throw new CommandError('That task is no longer in the plan.'); })();
  const withTask = (id, patch) => ({ ...plan, tasks: plan.tasks.map(t => (t.id === id ? { ...t, ...patch } : t)) });
  switch (cmd.kind) {
    case 'batch': {
      let p = plan; const undos = [];
      for (const c of cmd.cmds) { const r = apply(p, c); p = r.plan; undos.unshift(r.undo); }
      return { plan: p, undo: { kind: 'batch', cmds: undos } };
    }
    case 'set': {
      if (!FIELDS.has(cmd.field)) throw new CommandError('Unknown field ' + cmd.field + '.');
      check(cmd.field, cmd.value);
      const old = task(cmd.id)[cmd.field];
      if (cmd.field === 'excluded' && cmd.value && plan.tasks.some(t => t.parent === cmd.id && !t.excluded)) throw new CommandError('Exclude or move its subtasks first.');
      return { plan: withTask(cmd.id, { [cmd.field]: cmd.value }), undo: { kind: 'set', id: cmd.id, field: cmd.field, value: old } };
    }
    case 'patch': { // several fields of one task as one edit (e.g. duration, work and units together)
      const t = task(cmd.id), old = {};
      for (const [f, v] of Object.entries(cmd.patch)) { if (!FIELDS.has(f)) throw new CommandError('Unknown field ' + f + '.'); check(f, v); old[f] = t[f]; }
      return { plan: withTask(cmd.id, cmd.patch), undo: { kind: 'patch', id: cmd.id, patch: old } };
    }
    case 'add': {
      const t = cmd.task;
      if (!String(t.id).startsWith('new:') || plan.tasks.some(x => x.id === t.id)) throw new CommandError('New tasks need a new id.');
      check('name', t.name);
      return { plan: { ...plan, tasks: [...plan.tasks, { mode: 'auto', duration: 0, progress: 0, ...t }] }, undo: { kind: 'remove', id: t.id } };
    }
    case 'remove': { // only tasks not yet created in Jira; Jira issues are excluded instead
      const t = task(cmd.id);
      if (!String(t.id).startsWith('new:')) throw new CommandError('Jira issues are excluded from the plan, not removed.');
      if (plan.tasks.some(x => x.parent === t.id)) throw new CommandError('Remove or move its subtasks first.');
      const links = plan.links.filter(l => l.from === t.id || l.to === t.id);
      const undo = { kind: 'batch', cmds: [{ kind: 'add', task: t }, ...links.map(l => ({ kind: 'link', ...l }))] };
      return { plan: { ...plan, tasks: plan.tasks.filter(x => x !== t), links: plan.links.filter(l => !links.includes(l)) }, undo };
    }
    case 'link': {
      const { from, to } = cmd, type = cmd.type ?? 'FS', lag = Math.round(cmd.lag ?? 0);
      if (!LINK_TYPES.includes(type)) throw new CommandError('Link type is FS, SS, FF or SF.');
      if (!Number.isFinite(lag)) throw new CommandError('Lag must be a number.');
      task(from); task(to);
      if (from === to) throw new CommandError('A task cannot depend on itself.');
      const kids = tree(plan.tasks);
      if ((kids.get(from) ?? []).length || (kids.get(to) ?? []).length) throw new CommandError('Link the tasks inside a summary, not the summary itself.');
      const old = plan.links.find(l => l.from === from && l.to === to);
      if (!old) {
        const edges = new Map();
        for (const l of [...plan.links, { from, to }]) { if (!edges.has(l.from)) edges.set(l.from, []); edges.get(l.from).push(l.to); }
        const loop = findCycle(edges, [from]);
        if (loop) {
          const label = id => { const t = plan.tasks.find(x => x.id === id); return t?.key || t?.name || id; };
          throw new CommandError('That link would make a loop: ' + loop.map(label).join(' → ') + '.');
        }
      }
      const link = { ...old, from, to, type, lag, ...(cmd.jiraId ? { jiraId: cmd.jiraId } : {}) };
      const links = old ? plan.links.map(l => (l === old ? link : l)) : [...plan.links, link];
      return { plan: { ...plan, links }, undo: old ? { kind: 'link', ...old } : { kind: 'unlink', from, to } };
    }
    case 'unlink': {
      const old = plan.links.find(l => l.from === cmd.from && l.to === cmd.to);
      if (!old) throw new CommandError('That link is no longer in the plan.');
      return { plan: { ...plan, links: plan.links.filter(l => l !== old) }, undo: { kind: 'link', ...old } };
    }
    case 'move': {
      const t = task(cmd.id), parent = cmd.parent ?? null;
      if (parent != null) { task(parent); if (isAncestor(plan.tasks, t.id, parent)) throw new CommandError('A task cannot move under itself.'); }
      // A summary with links can't take children: its links would stop being scheduled.
      if (parent != null && plan.links.some(l => l.from === parent || l.to === parent)) throw new CommandError('Remove the links of ' + (task(parent).key || task(parent).name) + ' before giving it subtasks.');
      return { plan: withTask(t.id, { parent, order: cmd.order }), undo: { kind: 'move', id: t.id, parent: t.parent ?? null, order: t.order } };
    }
    default:
      throw new CommandError('Unknown command ' + cmd.kind + '.');
  }
}

/** Undo/redo history around apply(). */
export function history(initial) {
  let plan = initial; const done = [], undone = [];
  return {
    get plan() { return plan; },
    get canUndo() { return done.length > 0; },
    get canRedo() { return undone.length > 0; },
    run(cmd) { const r = apply(plan, cmd); plan = r.plan; done.push({ cmd, undo: r.undo }); undone.length = 0; return plan; },
    undo() { const e = done.pop(); if (!e) return plan; plan = apply(plan, e.undo).plan; undone.push(e); return plan; },
    redo() { const e = undone.pop(); if (!e) return plan; const r = apply(plan, e.cmd); plan = r.plan; done.push({ cmd: e.cmd, undo: r.undo }); return plan; },
    /** Replace the plan (after a save or reload); the history is cleared. */
    reset(p) { plan = p; done.length = 0; undone.length = 0; return plan; },
    /** The commands applied since the last reset, in order (a scenario or a change request is this list). */
    get log() { return done.map(e => e.cmd); }
  };
}

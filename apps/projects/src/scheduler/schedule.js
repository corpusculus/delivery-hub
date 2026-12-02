// Critical Path Method scheduler. Pure function: plan in, dates/slack/warnings out. Times are working minutes (calendar.js).
import { createCalendar } from './calendar.js';

export const LINK_TYPES = ['FS', 'SS', 'FF', 'SF'];

/** Children by parent id, in WBS order; tasks whose parent is missing hang at the top. */
export function tree(tasks) {
  const ids = new Set(tasks.map(t => t.id)), kids = new Map([[null, []]]);
  for (const t of tasks) { const p = t.parent != null && ids.has(t.parent) && t.parent !== t.id ? t.parent : null; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(t); }
  for (const list of kids.values()) list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.key ?? a.id).localeCompare(String(b.key ?? b.id), undefined, { numeric: true }));
  return kids;
}

/** Tasks in outline order with WBS numbers ('1', '1.2', …) and depth. Parent loops are cut at the first repeat. */
export function outline(tasks) {
  const kids = tree(tasks), out = [], seen = new Set();
  const walk = (parent, prefix, depth) => (kids.get(parent) ?? []).forEach((t, i) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    const wbs = prefix + (i + 1);
    out.push({ task: t, wbs, depth, summary: (kids.get(t.id) ?? []).length > 0 });
    walk(t.id, wbs + '.', depth + 1);
  });
  walk(null, '', 0);
  // Tasks only reachable through a parent loop.
  for (const t of tasks) if (!seen.has(t.id)) { seen.add(t.id); out.push({ task: t, wbs: String(out.length + 1), depth: 0, summary: false }); }
  return out;
}

/**
 * Directed links that close a loop, found by depth-first search. Returns one loop as a list of task ids, or null.
 * `edges` maps id → successor ids.
 */
export function findCycle(edges, start) {
  const state = new Map(), stack = [];
  const visit = id => {
    state.set(id, 1); stack.push(id);
    for (const s of edges.get(id) ?? []) {
      if (state.get(s) === 1) return [...stack.slice(stack.indexOf(s)), s];
      if (!state.has(s)) { const c = visit(s); if (c) return c; }
    }
    state.set(id, 2); stack.pop();
    return null;
  };
  for (const id of start ?? edges.keys()) if (!state.has(id)) { const c = visit(id); if (c) return c; }
  return null;
}

/**
 * Schedule a plan. Options: `today` (ISO) drives overdue warnings; `absences` (Map resource id → Set of ISO dates)
 * stops work on days when every resource of a task is away.
 * Returns { byId: Map(id → row), start, finish, warnings, cal, links (the scheduled links: loops broken) } where a row is
 * { start, finish (working minutes), startDate, finishDate, ts, fs (slack minutes), critical, summary, warnings[] }.
 */
export function schedule(plan, opts = {}) {
  const { today } = opts;
  const tasks = plan.tasks.filter(t => !t.excluded), name = id => { const t = byTask.get(id); return t ? (t.key ? t.key + ' ' : '') + t.name : id; };
  const byTask = new Map(tasks.map(t => [t.id, t]));
  const cal = createCalendar(plan.calendar, plan.projectStart);
  const projectStart = cal.toWork(plan.projectStart);
  const kidsOf = tree(tasks), rows = outline(tasks), summary = new Set(rows.filter(r => r.summary).map(r => r.task.id));
  const leaves = tasks.filter(t => !summary.has(t.id));
  const warnings = [], rowWarn = new Map(), warn = (id, text) => { if (!rowWarn.has(id)) rowWarn.set(id, []); rowWarn.get(id).push(text); };
  const dur = t => (t.milestone ? 0 : Math.max(0, Math.round(t.duration ?? 0)));

  // ---- links: both ends must be scheduled leaf tasks ----
  const links = [];
  for (const l of plan.links) {
    if (!byTask.has(l.from) || !byTask.has(l.to) || l.from === l.to) continue;
    if (summary.has(l.from) || summary.has(l.to)) { warn(l.to, 'Link from ' + name(l.from) + ' ignored: links to or from summary tasks are not scheduled.'); continue; }
    links.push({ ...l, type: LINK_TYPES.includes(l.type) ? l.type : 'FS', lag: Math.round(l.lag ?? 0) });
  }
  // ---- break loops: drop the closing link of each loop and say which ----
  for (;;) {
    const edges = new Map();
    for (const l of links) { if (!edges.has(l.from)) edges.set(l.from, []); edges.get(l.from).push(l.to); }
    const loop = findCycle(edges);
    if (!loop) break;
    const [a, b] = loop.slice(-2), i = links.findIndex(l => l.from === a && l.to === b);
    links.splice(i, 1);
    const text = 'Circular dependency ' + loop.map(name).join(' → ') + '. The link ' + name(a) + ' → ' + name(b) + ' is ignored until the loop is removed.';
    warnings.push(text); warn(b, text);
  }
  const preds = new Map(), succs = new Map();
  for (const l of links) { (preds.get(l.to) ?? preds.set(l.to, []).get(l.to)).push(l); (succs.get(l.from) ?? succs.set(l.from, []).get(l.from)).push(l); }

  // ---- topological order (Kahn), O(V + E) ----
  const indeg = new Map(leaves.map(t => [t.id, (preds.get(t.id) ?? []).length])), order = [];
  const queue = leaves.filter(t => indeg.get(t.id) === 0).map(t => t.id);
  while (queue.length) { const id = queue.shift(); order.push(id); for (const l of succs.get(id) ?? []) { indeg.set(l.to, indeg.get(l.to) - 1); if (indeg.get(l.to) === 0) queue.push(l.to); } }

  // ---- per-task inputs: constraint, blocked dates (all assigned resources absent), split gaps, leveling delay ----
  const constraintOf = t => (t.constraint?.type && t.constraint.type !== 'ASAP' ? t.constraint : t.snet ? { type: 'SNET', date: t.snet } : null);
  const absent = opts.absences ?? new Map(); // resource id → Set of ISO dates
  const blockedOf = t => {
    const res = (t.assignments ?? []).filter(a => a.units > 0).map(a => absent.get(a.resource) ?? new Set());
    if (!res.length || res.some(r => !r.size)) return null;
    return new Set([...res[0]].filter(d => res.every(r => r.has(d))));
  };
  const gaps = t => (t.splits ?? []).reduce((sum, g) => sum + Math.max(0, g.gap ?? 0), 0);
  const blocked = new Map(leaves.map(t => [t.id, blockedOf(t)]));
  const endOf = (t, es) => cal.advance(es, dur(t), blocked.get(t.id)) + gaps(t);
  const startOf = (t, lf) => cal.retreat(lf - gaps(t), dur(t), blocked.get(t.id));
  // Finished work stays where Jira has it: it neither moves nor pushes its successors.
  const finished = t => t.done && !t.external && (t.jira?.start || t.jira?.due);
  const pinned = t => (t.mode === 'manual' && t.start) || ['MSO', 'MFO'].includes(constraintOf(t)?.type) || t.external || finished(t);

  // ---- forward pass: earliest dates ----
  const ES = new Map(), EF = new Map();
  /** Earliest start the links allow, for a task of duration d. */
  const required = (id, d, S, F) => {
    let es = -Infinity;
    for (const l of preds.get(id) ?? []) {
      const v = l.type === 'FS' ? F.get(l.from) + l.lag : l.type === 'SS' ? S.get(l.from) + l.lag : l.type === 'FF' ? F.get(l.from) + l.lag - d : S.get(l.from) + l.lag - d;
      if (v > es) es = v;
    }
    return es;
  };
  for (const id of order) {
    const t = byTask.get(id), d = dur(t) + gaps(t), byLinks = required(id, d, ES, EF), c = constraintOf(t);
    let es;
    if (t.external) es = cal.toWork(t.start);
    else if (finished(t)) es = t.jira.due ? cal.toWorkEnd(t.jira.due) - d : cal.toWork(t.jira.start); // by its finish, as a milestone ends its day
    else if (t.mode === 'manual' && t.start) {
      es = cal.toWork(t.start);
      if (byLinks > es) warn(id, 'Manually scheduled before its predecessors allow (' + cal.dateOf(byLinks) + '). The date is kept.');
    } else if (c?.type === 'MSO' || c?.type === 'MFO') {
      // Hard constraints are kept even against links; the conflict is reported, never hidden.
      es = c.type === 'MSO' ? cal.toWork(c.date) : cal.toWorkEnd(c.date) - d;
      if (byLinks > es) warn(id, (c.type === 'MSO' ? 'Must start on ' : 'Must finish on ') + c.date + ' conflicts with its predecessors (earliest ' + cal.dateOf(byLinks) + ').');
    } else {
      es = Math.max(projectStart, byLinks);
      if (c?.type === 'SNET') es = Math.max(es, cal.toWork(c.date));
      if (c?.type === 'FNET') es = Math.max(es, cal.toWorkEnd(c.date) - d);
      es += Math.max(0, t.levelDelay ?? 0);
    }
    if (dur(t) > 0 && blocked.get(id)) es = cal.advance(es, 0, blocked.get(id)); // don't start on a day nobody can work
    ES.set(id, es); EF.set(id, endOf(t, es));
  }
  const earlyFinish = Math.max(projectStart, ...order.map(id => EF.get(id)));
  // Scheduling from a finish date: everything is planned as late as that date allows.
  const fromFinish = plan.scheduleFrom === 'finish' && plan.projectFinish;
  const finish = fromFinish ? cal.toWorkEnd(plan.projectFinish) : earlyFinish;
  if (fromFinish && earlyFinish > finish) warnings.push('The plan cannot finish by ' + plan.projectFinish + ': its earliest finish is ' + cal.finishDateOf(earlyFinish) + '.');

  // ---- backward pass: latest dates (deadlines and "no later than" constraints pull them in → negative slack when missed) ----
  const LS = new Map(), LF = new Map();
  for (const id of [...order].reverse()) {
    const t = byTask.get(id), d = dur(t) + gaps(t), c = constraintOf(t);
    let lf = finish;
    if (t.deadline) lf = Math.min(lf, cal.toWorkEnd(t.deadline));
    if (c?.type === 'FNLT' || c?.type === 'MFO') lf = Math.min(lf, cal.toWorkEnd(c.date));
    if (c?.type === 'SNLT' || c?.type === 'MSO') lf = Math.min(lf, cal.toWork(c.date) + d);
    for (const l of succs.get(id) ?? []) {
      const v = l.type === 'FS' ? LS.get(l.to) - l.lag : l.type === 'SS' ? LS.get(l.to) - l.lag + d : l.type === 'FF' ? LF.get(l.to) - l.lag : LF.get(l.to) - l.lag + d;
      if (v < lf) lf = v;
    }
    LF.set(id, lf); LS.set(id, startOf(t, lf));
  }

  // ---- results for leaves ----
  const byId = new Map();
  for (const id of order) {
    const t = byTask.get(id), c = constraintOf(t);
    let es = ES.get(id), ef = EF.get(id);
    const ts = LS.get(id) - es;
    let fs = finish - ef;
    for (const l of succs.get(id) ?? []) {
      const v = l.type === 'FS' ? ES.get(l.to) - (ef + l.lag) : l.type === 'SS' ? ES.get(l.to) - (es + l.lag) : l.type === 'FF' ? EF.get(l.to) - (ef + l.lag) : EF.get(l.to) - (es + l.lag);
      if (v < fs) fs = v;
    }
    fs = Math.max(0, Math.min(fs, ts));
    // As late as possible: use the free slack, so successors don't move. From a finish date: every automatic task goes late.
    if (!pinned(t) && (c?.type === 'ALAP' || fromFinish)) {
      const late = fromFinish ? LS.get(id) : es + fs;
      if (late > es) { es = late; ef = fromFinish ? LF.get(id) : ef + fs; fs = 0; }
    }
    // A milestone after a predecessor sits on the day the predecessor ends (Friday 17:00, not Monday 09:00), as in MS Project.
    const finishDate = ef > es || preds.has(id) ? cal.finishDateOf(ef) : cal.dateOf(es);
    const startDate = ef > es || !preds.has(id) ? cal.dateOf(es) : finishDate;
    if (t.deadline && finishDate > t.deadline) warn(id, 'Finishes ' + finishDate + ', after its deadline ' + t.deadline + '.');
    if (c?.type === 'SNLT' && startDate > c.date) warn(id, 'Starts ' + startDate + ', after its "start no later than" date ' + c.date + '.');
    if (c?.type === 'FNLT' && finishDate > c.date) warn(id, 'Finishes ' + finishDate + ', after its "finish no later than" date ' + c.date + '.');
    if (today && !t.done && !t.external && finishDate < today) warn(id, 'Overdue: planned to finish ' + finishDate + ' and not done.');
    byId.set(id, { start: es, finish: ef, startDate, finishDate, ts, fs, critical: ts <= 0, summary: false, warnings: rowWarn.get(id) ?? [] });
  }
  // ---- summary roll-up, deepest first ----
  for (const r of [...rows].reverse()) {
    if (!r.summary) continue;
    const kids = (kidsOf.get(r.task.id) ?? []).map(k => byId.get(k.id)).filter(Boolean);
    if (!kids.length) continue;
    const start = Math.min(...kids.map(k => k.start)), end = Math.max(...kids.map(k => k.finish));
    byId.set(r.task.id, { start, finish: end, startDate: cal.dateOf(start), finishDate: end > start ? cal.finishDateOf(end) : cal.dateOf(start), ts: Math.min(...kids.map(k => k.ts)), fs: 0, critical: kids.some(k => k.critical), summary: true, warnings: rowWarn.get(r.task.id) ?? [] });
  }
  return { byId, start: projectStart, finish, finishDate: finish > projectStart ? cal.finishDateOf(finish) : plan.projectStart, warnings, cal, rows, links };
}

/** Duration-weighted progress of a summary from its leaf descendants, or the task's own. */
export function progressOf(plan, id, result) {
  const row = result.byId.get(id);
  if (!row?.summary) { const t = plan.tasks.find(x => x.id === id); return t?.done ? 100 : t?.progress ?? 0; }
  const kids = plan.tasks.filter(t => t.parent === id && !t.excluded);
  let w = 0, p = 0;
  for (const k of kids) { const r = result.byId.get(k.id), d = r ? Math.max(1, r.finish - r.start) : 1; w += d; p += d * progressOf(plan, k.id, result); }
  return w ? Math.round(p / w) : 0;
}

// Imported outlines (MS Project XML, CSV) → one undoable batch command adding new tasks; JSON backup → restore command.
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `parsed` = { tasks: [{ ref, level, name, duration, milestone, mode, start, snet, deadline, progress }], links: [{ from, to, type, lag }] } (refs are the file's ids).
 * New tasks go to the end of the plan, keeping the file's hierarchy. Returns { cmd, count }.
 */
export function importCommand(parsed, plan) {
  const top = Math.max(0, ...plan.tasks.filter(t => t.parent == null).map(t => t.order ?? 0)) + 1;
  const stamp = Date.now().toString(36), idOf = new Map(), stack = [], cmds = [];
  parsed.tasks.forEach((t, i) => {
    const id = 'new:' + stamp + ':' + i;
    idOf.set(t.ref, id);
    stack.length = Math.max(0, Math.min(stack.length, t.level - 1));
    const parent = stack.at(-1) ?? null;
    stack.push(id);
    const task = { id, name: String(t.name || 'Task').slice(0, 255), parent, order: parent ? i : top + i, duration: Math.max(0, Math.round(t.milestone ? 0 : t.duration || 0)), milestone: !!t.milestone, mode: t.mode === 'manual' && ISO.test(t.start ?? '') ? 'manual' : 'auto', progress: t.progress || 0 };
    if (task.mode === 'manual') task.start = t.start;
    if (ISO.test(t.snet ?? '')) task.snet = t.snet;
    if (ISO.test(t.deadline ?? '')) task.deadline = t.deadline;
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
  return { cmd: { kind: 'batch', cmds }, count: parsed.tasks.length, links: parsed.links.length - dropped, dropped };
}

export const BACKUP_FORMAT = 'pm-planner-backup';
const FIELDS = ['name', 'duration', 'milestone', 'mode', 'start', 'snet', 'deadline', 'progress', 'excluded'];

export function backupOf(plan, settings) {
  return { format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), settings,
    tasks: plan.tasks.map(t => ({ id: t.id, key: t.key, parent: t.parent ?? null, order: t.order ?? 0, ...Object.fromEntries(FIELDS.map(f => [f, t[f]])) })),
    links: plan.links.map(({ from, to, type, lag }) => ({ from, to, type, lag })) };
}

/** Restore a backup onto the issues it was taken from (matched by issue id). Returns { cmd, matched, missing }. */
export function restoreCommand(backup, plan) {
  if (backup?.format !== BACKUP_FORMAT) throw new Error('This is not a PM Planner backup file.');
  const byId = new Map(plan.tasks.map(t => [t.id, t])), cmds = [];
  const known = backup.tasks.filter(t => byId.has(String(t.id)));
  // Links go first so a task can become a summary again (summaries cannot keep links).
  const want = new Set(backup.links.map(l => l.from + '>' + l.to));
  for (const l of plan.links) if (!want.has(l.from + '>' + l.to)) cmds.push({ kind: 'unlink', from: l.from, to: l.to });
  for (const b of known) {
    const t = byId.get(String(b.id));
    for (const f of FIELDS) if (b[f] !== undefined && b[f] !== t[f] && !(f === 'name' && !b[f])) cmds.push({ kind: 'set', id: t.id, field: f, value: b[f] });
    if ((b.parent ?? null) !== (t.parent ?? null) || b.order !== t.order) cmds.push({ kind: 'move', id: t.id, parent: b.parent != null && byId.has(String(b.parent)) ? String(b.parent) : null, order: b.order });
  }
  for (const l of backup.links) if (byId.has(String(l.from)) && byId.has(String(l.to))) cmds.push({ kind: 'link', from: String(l.from), to: String(l.to), type: l.type, lag: l.lag });
  return { cmd: { kind: 'batch', cmds }, matched: known.length, missing: backup.tasks.length - known.length };
}

// "Update progress": each task's % complete as planned on a status date, like MS Project's Update Project.

/**
 * Patches setting each open leaf task (optionally only `ids`) to the share of its planned working time that lies on or before `statusDate`.
 * Progress only goes up: work reported ahead of plan is kept. Done tasks (from the Jira status) and summaries are left alone.
 * Returns { cmd, count }.
 */
export function progressCommand(plan, result, statusDate, ids = null) {
  const cmds = [], end = result.cal.toWorkEnd(statusDate);
  for (const t of plan.tasks) {
    const row = result.byId.get(t.id);
    if (!row || row.summary || t.done || t.excluded || t.external || (ids && !ids.has(t.id))) continue;
    const span = row.finish - row.start;
    const pct = row.finishDate <= statusDate ? 100 : row.startDate > statusDate || span <= 0 ? 0 : Math.max(0, Math.min(100, Math.round(((end - row.start) / span) * 100)));
    if (pct > (t.progress ?? 0)) cmds.push({ kind: 'set', id: t.id, field: 'progress', value: pct });
  }
  return { cmd: { kind: 'batch', cmds }, count: cmds.length };
}

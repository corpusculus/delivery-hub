// Network diagram (PERT) layout: one box per scheduled leaf task, columns by longest path over the links.
export const NODE = { w: 180, h: 64, gapX: 60, gapY: 24 };

/** Returns { nodes: [{ id, col, row, x, y }], edges: [{ from, to, type, critical }], width, height }. */
export function layout(plan, result) {
  const row = id => result.byId.get(id);
  const ids = plan.tasks.filter(t => !t.excluded && row(t.id) && !row(t.id).summary).map(t => t.id), set = new Set(ids);
  const links = plan.links.filter(l => set.has(l.from) && set.has(l.to) && l.from !== l.to);
  const preds = new Map(ids.map(id => [id, []])), succs = new Map(ids.map(id => [id, []]));
  for (const l of links) { preds.get(l.to).push(l.from); succs.get(l.from).push(l.to); }

  // Longest-path rank in topological order (Kahn). A loop (schedule() reports it) is broken at the first waiting task.
  const indeg = new Map(ids.map(id => [id, preds.get(id).length])), col = new Map(), queue = ids.filter(id => !indeg.get(id));
  while (col.size < ids.length) {
    if (!queue.length) queue.push(ids.find(id => !col.has(id)));
    const id = queue.shift();
    if (col.has(id)) continue;
    col.set(id, Math.max(0, ...preds.get(id).filter(p => col.has(p)).map(p => col.get(p) + 1)));
    for (const s of succs.get(id)) { indeg.set(s, indeg.get(s) - 1); if (indeg.get(s) === 0) queue.push(s); }
  }

  const cols = [];
  for (const id of ids) (cols[col.get(id)] ??= []).push(id);
  const nodes = [];
  cols.forEach((list, c) => {
    list.sort((a, b) => row(a).start - row(b).start || String(a).localeCompare(String(b), undefined, { numeric: true }));
    list.forEach((id, r) => nodes.push({ id, col: c, row: r, x: c * (NODE.w + NODE.gapX), y: r * (NODE.h + NODE.gapY) }));
  });
  const edges = links.map(l => ({ from: l.from, to: l.to, type: l.type ?? 'FS', critical: !!(row(l.from).critical && row(l.to).critical) }));
  const rows = Math.max(0, ...cols.map(l => l?.length ?? 0));
  return { nodes, edges, width: cols.length ? cols.length * (NODE.w + NODE.gapX) - NODE.gapX : 0, height: rows ? rows * (NODE.h + NODE.gapY) - NODE.gapY : 0 };
}

// Save loop: claims the next revision, then writes to Jira in small chunks (new issues, then dates + properties, then links).
// Each chunk is one resolver call as the signed-in user; whatever Jira refuses is returned and stays a pending change.
import { changes, renameTasks, markSaved } from './jira-map.js';
import { schedule } from './scheduler/schedule.js';
import { apply } from './scheduler/commands.js';

/** Most items per write call; the resolvers refuse larger chunks. */
export const CHUNK = { create: 50, update: 25, link: 50 };
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

/**
 * Returns { rev, plan, loaded, failed: [{ what, error }] }. Throws (code 'stale') only when someone else saved first;
 * a later failure is reported per chunk, so what did reach Jira is kept and never written twice.
 * `options` are the schedule options the user saw (absences), so Jira gets exactly the dates on screen.
 */
export async function saveAll({ call, rev, loaded, plan, onProgress = () => {}, options = {} }) {
  const begin = await call('beginSave', { rev }), failed = [], ids = {};
  /** Run one chunk; false when the call itself failed (its items stay pending). */
  const attempt = async (what, fn) => { try { await fn(); return true; } catch (e) { failed.push({ what, error: e.message }); return false; } };
  let c = changes(loaded, plan, schedule(plan, options));
  // New issues are written twice: created, then updated with their dates.
  const total = 2 * c.create.length + c.update.length + c.linkAdd.length + c.linkRemove.length;
  let done = 0;
  const step = n => onProgress((done += n), total);

  for (const items of chunks(c.create, CHUNK.create)) {
    await attempt(items.length + ' new issues', async () => {
      const res = await call('createIssues', { rev: begin.rev, items });
      plan = renameTasks(plan, res.ids);
      Object.assign(ids, res.ids);
      for (const f of res.failed) failed.push({ what: items.find(i => i.tmp === f.tmp)?.name ?? 'New task', error: f.error });
    });
    step(items.length);
  }
  // New issues now have ids; their dates and planning data are ordinary updates.
  c = changes(loaded, plan, schedule(plan, options));
  for (const items of chunks(c.update, CHUNK.update)) {
    await attempt(items.length + ' issue updates', async () => {
      const res = await call('updateIssues', { rev: begin.rev, items }), bad = new Set(res.failed.map(f => f.id));
      plan = markSaved(plan, items.filter(i => !bad.has(i.id)), []);
      for (const f of res.failed) failed.push({ what: f.key ?? f.id, error: f.error });
    });
    step(items.length);
  }
  // Links still in Jira (a removal that failed) are remembered as loaded, so the next save tries again.
  const ops = [...c.linkRemove.map(l => ({ remove: l })), ...c.linkAdd.map(l => ({ add: l }))], stillInJira = [];
  const loadedLink = jiraId => loaded.links.find(l => l.jiraId === jiraId);
  for (const part of chunks(ops, CHUNK.link)) {
    const remove = part.filter(o => o.remove).map(o => o.remove), add = part.filter(o => o.add).map(o => o.add);
    const ok = await attempt(part.length + ' link changes', async () => {
      const res = await call('linkIssues', { rev: begin.rev, remove, add });
      plan = markSaved(plan, [], res.added);
      const key = id => plan.tasks.find(t => t.id === id)?.key ?? id;
      for (const f of res.failed) {
        failed.push({ what: 'Link ' + key(f.from) + ' → ' + key(f.to), error: f.error });
        if (f.jiraId) stillInJira.push(loadedLink(f.jiraId));
      }
    });
    if (!ok) stillInJira.push(...remove.map(r => loadedLink(r.jiraId)));
    step(part.length);
  }
  return { rev: begin.rev, plan, ids, loaded: { ...plan, links: [...plan.links, ...stillInJira.filter(Boolean)] }, failed };
}

/** Task ids an edit touches (its task, a new parent, both ends of a link). */
export function touchedIds(cmd, out = new Set()) {
  if (cmd.kind === 'batch') for (const c of cmd.cmds) touchedIds(c, out);
  for (const id of [cmd.id, cmd.task?.id, cmd.task?.parent, cmd.parent, cmd.from, cmd.to]) if (id != null) out.add(String(id));
  return out;
}

/**
 * Someone else saved first: replay my edits (`log`, made on `loaded`) on their newer plan `fresh`.
 * Refused when the log does not reproduce `current` (edits it cannot see), when we both changed a task, or when an edit no longer applies.
 * Returns { ok: true, plan } or { ok: false, conflicts: [ids], error? }.
 */
export function rebaseEdits({ loaded, fresh, current, log }) {
  const json = p => JSON.stringify({ tasks: [...p.tasks].sort((a, b) => (a.id < b.id ? -1 : 1)), links: p.links.map(l => [l.from, l.to, l.type, l.lag]).sort() });
  let replayed = loaded;
  try { for (const c of log) replayed = apply(replayed, c).plan; } catch { return { ok: false, conflicts: [], error: 'history' }; }
  if (json(replayed) !== json(current)) return { ok: false, conflicts: [], error: 'history' };
  const theirs = new Set(), was = new Map(loaded.tasks.map(t => [t.id, JSON.stringify(t)])), now = new Map(fresh.tasks.map(t => [t.id, JSON.stringify(t)]));
  for (const id of new Set([...was.keys(), ...now.keys()])) if (was.get(id) !== now.get(id)) theirs.add(id);
  const linkKey = l => l.from + '>' + l.to + ':' + l.type + ':' + l.lag, before = new Set(loaded.links.map(linkKey)), after = new Set(fresh.links.map(linkKey));
  for (const l of [...loaded.links.filter(l => !after.has(linkKey(l))), ...fresh.links.filter(l => !before.has(linkKey(l)))]) theirs.add(l.from).add(l.to);
  const conflicts = [...touchedIds({ kind: 'batch', cmds: log })].filter(id => theirs.has(id));
  if (conflicts.length) return { ok: false, conflicts };
  let plan = fresh;
  try { for (const c of log) plan = apply(plan, c).plan; } catch (e) { return { ok: false, conflicts: [], error: e.message }; }
  return { ok: true, plan };
}

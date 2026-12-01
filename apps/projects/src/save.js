// Save loop: claims the next revision, then writes to Jira in small chunks (new issues, then dates + properties, then links).
// Each chunk is one resolver call as the signed-in user; whatever Jira refuses is returned and stays a pending change.
import { changes, renameTasks, markSaved } from './jira-map.js';
import { schedule } from './scheduler/schedule.js';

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

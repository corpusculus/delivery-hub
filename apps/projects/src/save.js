// Save loop: claims the next revision, then writes to Jira in small chunks (new issues, then dates + properties, then links).
// Each chunk is one resolver call as the signed-in user; whatever Jira refuses is returned and stays a pending change.
import { changes, renameTasks, markSaved } from './jira-map.js';
import { schedule } from './scheduler/schedule.js';
import { apply } from './scheduler/commands.js';

/** Most items per write call; the resolvers refuse larger chunks. */
// Small chunks: Forge stops a call after about 25 seconds; a create carries a description and an assignee, an update may be retried without notifications.
export const CHUNK = { create: 10, update: 10, link: 25, notice: 50 };
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

/**
 * Returns { rev, plan, loaded, ids, failed: [{ what, error }], warnings: [{ what, error }], planned, created }. Throws (code 'stale') only
 * when someone else saved first; a later failure is reported per chunk, so what did reach Jira is kept and never written twice.
 * `planned` new tasks were to be created, `created` of them now are Jira issues.
 * `options` are the schedule options the user saw (absences), so Jira gets exactly the dates on screen.
 * `accountOf(resource id)` → Jira account, for assignees (see changes()).
 */
export async function saveAll({ call, rev, loaded, plan, onProgress = () => {}, options = {}, accountOf, teamDates = new Map(), wait = ms => new Promise(r => setTimeout(r, ms)) }) {
  const begin = await call('beginSave', { rev }), failed = [], warnings = [], ids = {};
  /** Run one chunk; false when the call itself failed (its items stay pending). */
  const attempt = async (what, fn) => { try { await fn(); return true; } catch (e) { failed.push({ what, error: e.message }); return false; } };
  const diff = () => changes(loaded, plan, schedule(plan, options), { accountOf });
  /** Issues Jira created for these new tasks in a call that never answered (timed out): taken instead of created again. */
  const recover = async tmps => {
    const want = new Set(tmps), got = {};
    for (const f of (await call('findCreated')).found) if (want.has(f.tmp)) { got[f.tmp] = f.id; got[f.tmp + ':key'] = f.key; }
    if (Object.keys(got).length) { plan = renameTasks(plan, got); Object.assign(ids, got); }
    return got;
  };
  let c = diff();
  const planned = c.create.length;
  // An earlier save may have timed out after Jira created some of these: pick them up first, so pressing Save again never duplicates.
  if (c.create.length) {
    try { await recover(c.create.map(i => i.tmp)); } catch (e) { warnings.push({ what: 'Earlier saves', error: 'Could not check for issues an earlier save created: ' + e.message }); }
    c = diff();
  }
  // New issues are written twice: created, then updated with their dates.
  const total = 2 * c.create.length + c.update.length + c.linkAdd.length + c.linkRemove.length;
  let done = 0;
  const step = n => onProgress((done += n), total);

  for (const items of chunks(c.create, CHUNK.create)) {
    try {
      const res = await call('createIssues', { rev: begin.rev, items }), nameOf = tmp => items.find(i => i.tmp === tmp)?.name ?? 'New task';
      plan = renameTasks(plan, res.ids);
      Object.assign(ids, res.ids);
      for (const f of res.failed) failed.push({ id: f.tmp, what: nameOf(f.tmp), error: f.error });
      for (const w of res.warnings ?? []) warnings.push({ what: (res.ids[w.tmp + ':key'] ?? '') + ' ' + nameOf(w.tmp), error: w.error });
    } catch (e) {
      // No answer is not "not created": look for the issues before calling any of them failed.
      let left = items;
      for (const ms of [2000, 5000]) {
        await wait(ms);
        const got = await recover(left.map(i => i.tmp)).catch(() => ({}));
        left = left.filter(i => !got[i.tmp]);
        if (!left.length) break;
      }
      if (left.length) failed.push({ what: left.length + ' new issues (' + left.slice(0, 3).map(i => i.name).join(', ') + (left.length > 3 ? '…' : '') + ')', error: e.message + ' Save again: issues Jira created meanwhile are picked up, not created twice.' });
    }
    step(items.length);
  }
  // New issues now have ids; their dates and planning data are ordinary updates.
  c = diff();
  for (const items of chunks(c.update, CHUNK.update)) {
    await attempt(items.length + ' issue updates', async () => {
      const pending = items.map(it => teamDates.get(it.id) === it.due ? { ...it, proposedDate: it.due } : it);
      const res = await call('updateIssues', { rev: begin.rev, items: pending }), bad = new Set(res.failed.map(f => f.id));
      plan = markSaved(plan, items.filter(i => !bad.has(i.id)), []);
      for (const f of res.failed) failed.push({ id: f.id, what: f.key ?? f.id, error: f.error });
      for (const w of res.warnings ?? []) warnings.push({ what: w.key ?? w.id, error: w.error });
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
        failed.push({ id: f.to, what: 'Link ' + key(f.from) + ' → ' + key(f.to), error: f.error });
        if (f.jiraId) stillInJira.push(loadedLink(f.jiraId));
      }
    });
    if (!ok) stillInJira.push(...remove.map(r => loadedLink(r.jiraId)));
    step(part.length);
  }
  const created = Object.keys(ids).filter(k => !k.endsWith(':key')).length;
  return { rev: begin.rev, plan, ids, loaded: { ...plan, links: [...plan.links, ...stillInJira.filter(Boolean)] }, failed, warnings, planned, created };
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

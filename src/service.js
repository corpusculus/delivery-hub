// PM Planner backend. Storage and Jira are injected so the same code runs in Forge and in the local preview.
// Jira is always called as the signed-in user, so Jira's permissions and issue security decide what a user sees and changes.
// Storage keys per project p: 'p:<id>:settings', ':rev' (plan revision), ':rev-claim:N' (save claims),
// ':baselines' (list), ':baseline:<baselineId>:<chunk>'. Per user: 'u:<accountId>:view'.
import { toPlan, issueFields, PROPERTY } from './jira-map.js';
import { DEFAULT_CALENDAR } from './scheduler/calendar.js';

export class UserError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isIso = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
const MAX_ISSUES = 5000, MAX_BASELINES = 11, BASELINE_CHUNK = 2000;
const CHUNK = { create: 50, update: 25, link: 50 };

/** Run async jobs on items, a few at a time; returns results in order ({ ok, value } | { ok: false, error }). */
async function pool(items, n, job) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { ok: true, value: await job(items[i]) }; } catch (e) { out[i] = { ok: false, error: e.message || String(e) }; }
    }
  }));
  return out;
}

export function validateSettings(input, prev) {
  const s = { ...prev, ...input }, cal = { ...DEFAULT_CALENDAR, ...prev?.calendar, ...input.calendar };
  const fail = m => { throw new UserError(m); };
  if (!isIso(s.projectStart)) fail('Choose the project start date.');
  if (!Array.isArray(cal.week) || cal.week.length !== 7 || cal.week.some(m => !Number.isInteger(m) || m < 0 || m > 1440)) fail('Working hours per weekday must be between 0 and 24.');
  if (!cal.week.some(m => m > 0)) fail('At least one weekday needs working hours.');
  if (!Number.isInteger(cal.dayStart) || cal.dayStart < 0 || cal.dayStart >= 1440) fail('Choose when the working day starts.');
  if (!Number.isInteger(cal.dayMinutes) || cal.dayMinutes < 60 || cal.dayMinutes > 1440) fail('A day must be between 1 and 24 hours.');
  if (!Array.isArray(cal.holidays) || !cal.holidays.every(isIso)) fail('Holidays must be dates (YYYY-MM-DD).');
  if (typeof s.jql !== 'string' || s.jql.length > 2000) fail('The scope filter is too long.');
  if (typeof s.linkType !== 'string' || !s.linkType) fail('Choose the Jira link type used for dependencies.');
  if (s.startField != null && !/^[\w.-]+$/.test(s.startField)) fail('Choose the Start date field.');
  return { projectStart: s.projectStart, calendar: { week: cal.week, dayStart: cal.dayStart, dayMinutes: cal.dayMinutes, holidays: [...new Set(cal.holidays)].sort() }, jql: s.jql.trim(), linkType: s.linkType, startField: s.startField ?? null, taskType: s.taskType ?? null, milestoneType: s.milestoneType ?? null };
}

export function createService({ store, jira }) {
  const key = (ctx, k) => 'p:' + ctx.projectId + ':' + k;
  const needProject = ctx => { if (!/^\d+$/.test(String(ctx.projectId ?? ''))) throw new UserError('Open the planner from a Jira project.'); };

  /** Settings of the project; the first visit stores defaults so the project start stays put. */
  async function settingsOf(ctx) {
    const saved = await store.get(key(ctx, 'settings'));
    if (saved) return saved;
    const fields = await jira.fields();
    const start = fields.find(f => f.name === 'Start date' && f.schema?.type === 'date') ?? fields.find(f => /start date/i.test(f.name) && f.schema?.type === 'date');
    const defaults = validateSettings({ projectStart: new Date().toISOString().slice(0, 10), jql: '', linkType: 'Blocks', startField: start?.id ?? null }, {});
    await store.set(key(ctx, 'settings'), defaults);
    return defaults;
  }

  async function revOf(ctx) { return (await store.get(key(ctx, 'rev'))) ?? 0; }
  async function checkRev(ctx, rev) {
    if (rev !== (await revOf(ctx))) throw new UserError('Someone else saved this plan meanwhile. Reload to see their changes; your unsaved edits are lost on reload, so export them first if needed.', 'stale');
  }
  async function needAdmin(ctx) {
    if (!(await ctx.canAdmin())) throw new UserError('Only administrators of this Jira project can change its planner settings.');
  }

  async function searchAll(settings, ctx) {
    const jql = 'project = ' + ctx.projectId + (settings.jql ? ' AND (' + settings.jql + ')' : '') + ' ORDER BY key ASC';
    const issues = [];
    let nextPageToken;
    do {
      const page = await jira.search({ jql, fields: issueFields(settings), properties: [PROPERTY], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) });
      issues.push(...(page.issues ?? []));
      nextPageToken = page.isLast === false || page.nextPageToken ? page.nextPageToken : undefined;
    } while (nextPageToken && issues.length < MAX_ISSUES);
    return { issues: issues.slice(0, MAX_ISSUES), truncated: issues.length >= MAX_ISSUES && !!nextPageToken };
  }

  const api = {
    async getPlan(ctx) {
      const settings = await settingsOf(ctx);
      const [{ issues, truncated }, rev, baselines, view, canAdmin] = await Promise.all([searchAll(settings, ctx), revOf(ctx), store.get(key(ctx, 'baselines')), store.get('u:' + ctx.accountId + ':view'), ctx.canAdmin()]);
      const { tasks, links } = toPlan(issues, settings);
      return { rev, settings, plan: { projectStart: settings.projectStart, calendar: settings.calendar, tasks, links }, baselines: baselines ?? [], view: view ?? null, canAdmin, truncated };
    },

    /** Start a save: only one of two saves from the same revision wins. Returns the new revision the chunks must carry. */
    async beginSave(ctx, { rev }) {
      await checkRev(ctx, rev);
      if (!(await store.claim(key(ctx, 'rev-claim:' + (rev + 1))))) throw new UserError('Someone else is saving this plan right now. Reload and try again.', 'stale');
      await store.set(key(ctx, 'rev'), rev + 1);
      return { rev: rev + 1 };
    },

    async createIssues(ctx, { rev, items }) {
      await checkRev(ctx, rev);
      if (!Array.isArray(items) || items.length > CHUNK.create) throw new UserError('Create at most ' + CHUNK.create + ' issues at a time.');
      const settings = await settingsOf(ctx), types = await jira.issueTypes(ctx.projectId);
      const typeOf = want => types.find(t => t.id === want) ?? types.find(t => !t.subtask && t.name === 'Task') ?? types.find(t => !t.subtask);
      const task = typeOf(settings.taskType), milestone = typeOf(settings.milestoneType ?? settings.taskType);
      if (!task) throw new UserError('This project has no issue type for tasks.');
      const res = await jira.createIssues(items.map(i => ({ fields: { project: { id: String(ctx.projectId) }, issuetype: { id: (i.milestone ? milestone : task).id }, summary: String(i.name ?? '').slice(0, 255) || 'New task' } })));
      // Jira returns created issues in request order, skipping failed elements.
      const failedAt = new Map((res.errors ?? []).map(e => [e.failedElementNumber, Object.values(e.elementErrors?.errors ?? {}).join(' ') || (e.elementErrors?.errorMessages ?? []).join(' ') || 'Jira refused it.']));
      const ids = {}, failed = [];
      let k = 0;
      items.forEach((item, n) => {
        if (failedAt.has(n)) return failed.push({ tmp: item.tmp, error: failedAt.get(n) });
        const issue = res.issues[k++];
        ids[item.tmp] = String(issue.id); ids[item.tmp + ':key'] = issue.key;
      });
      return { ids, failed };
    },

    async updateIssues(ctx, { rev, items }) {
      await checkRev(ctx, rev);
      if (!Array.isArray(items) || items.length > CHUNK.update) throw new UserError('Update at most ' + CHUNK.update + ' issues at a time.');
      const settings = await settingsOf(ctx);
      const results = await pool(items, 5, async item => {
        if (!/^\d+$/.test(String(item.id))) throw new UserError('Not a Jira issue.');
        for (const d of [item.start, item.due]) if (d != null && !isIso(d)) throw new UserError('Dates must be YYYY-MM-DD.');
        if (JSON.stringify(item.property ?? null).length > 30000) throw new UserError('Too much planning data on one issue.');
        const fields = { duedate: item.due ?? null };
        if (item.name != null) { if (!String(item.name).trim()) throw new UserError('A task needs a name.'); fields.summary = String(item.name).slice(0, 255); }
        if (settings.startField) fields[settings.startField] = item.start ?? null;
        await jira.editIssue(item.id, { fields, properties: [{ key: PROPERTY, value: item.property }] });
      });
      return { failed: results.map((r, i) => (r.ok ? null : { id: items[i].id, key: items[i].key, error: r.error })).filter(Boolean) };
    },

    async linkIssues(ctx, { rev, add = [], remove = [] }) {
      await checkRev(ctx, rev);
      if (add.length + remove.length > CHUNK.link) throw new UserError('Change at most ' + CHUNK.link + ' links at a time.');
      const settings = await settingsOf(ctx), failed = [];
      const removed = await pool(remove, 5, l => jira.deleteLink(String(l.jiraId)));
      removed.forEach((r, i) => !r.ok && failed.push({ ...remove[i], error: r.error }));
      // The source (inward) issue is the predecessor: "A blocks B".
      const made = await pool(add, 5, l => jira.addLink({ type: { name: settings.linkType }, inwardIssue: { id: String(l.from) }, outwardIssue: { id: String(l.to) } }));
      made.forEach((r, i) => !r.ok && failed.push({ ...add[i], error: r.error }));
      // Jira does not return the new link's id; read it back from the predecessors.
      const ok = add.filter((_, i) => made[i].ok), added = [];
      if (ok.length) {
        const page = await jira.search({ jql: 'id in (' + [...new Set(ok.map(l => Number(l.from)))].join(',') + ')', fields: ['issuelinks'], maxResults: 100 });
        for (const issue of page.issues ?? [])
          for (const jl of issue.fields?.issuelinks ?? [])
            if (jl.type?.name === settings.linkType && jl.outwardIssue) {
              const l = ok.find(x => String(x.from) === String(issue.id) && String(x.to) === String(jl.outwardIssue.id));
              if (l) added.push({ from: String(l.from), to: String(l.to), jiraId: String(jl.id) });
            }
      }
      return { added, removed: remove.filter((_, i) => removed[i].ok).map(l => String(l.jiraId)), failed };
    },

    getSettings: async ctx => ({ settings: await settingsOf(ctx), canAdmin: await ctx.canAdmin() }),
    async saveSettings(ctx, { settings }) {
      await needAdmin(ctx);
      const next = validateSettings(settings ?? {}, await settingsOf(ctx));
      await store.set(key(ctx, 'settings'), next);
      return { settings: next };
    },
    async jiraOptions(ctx) {
      await needAdmin(ctx);
      const [fields, linkTypes, issueTypes] = await Promise.all([jira.fields(), jira.linkTypes(), jira.issueTypes(ctx.projectId)]);
      return {
        dateFields: fields.filter(f => f.schema?.type === 'date' && f.id !== 'duedate').map(f => ({ id: f.id, name: f.name })),
        linkTypes: linkTypes.map(t => ({ name: t.name, outward: t.outward })),
        issueTypes: issueTypes.filter(t => !t.subtask).map(t => ({ id: t.id, name: t.name }))
      };
    },

    async saveBaseline(ctx, { name, rows }) {
      const list = (await store.get(key(ctx, 'baselines'))) ?? [];
      if (list.length >= MAX_BASELINES) throw new UserError('A plan keeps at most ' + MAX_BASELINES + ' baselines. Delete one first.');
      name = String(name ?? '').trim().slice(0, 80);
      if (!name) throw new UserError('Name the baseline.');
      if (!Array.isArray(rows) || rows.length > MAX_ISSUES || !rows.every(r => Array.isArray(r) && /^\d+$/.test(r[0]) && isIso(r[1]) && isIso(r[2]) && Number.isFinite(r[3]))) throw new UserError('The baseline could not be read.');
      const id = Date.now().toString(36), chunks = Math.ceil(rows.length / BASELINE_CHUNK) || 1;
      for (let c = 0; c < chunks; c++) await store.set(key(ctx, 'baseline:' + id + ':' + c), rows.slice(c * BASELINE_CHUNK, (c + 1) * BASELINE_CHUNK));
      const entry = { id, name, at: new Date().toISOString(), by: ctx.accountId, chunks, count: rows.length };
      await store.set(key(ctx, 'baselines'), [...list, entry]);
      return { baseline: entry };
    },
    async getBaseline(ctx, { id }) {
      const entry = ((await store.get(key(ctx, 'baselines'))) ?? []).find(b => b.id === id);
      if (!entry) throw new UserError('That baseline was deleted.');
      const rows = (await Promise.all(Array.from({ length: entry.chunks }, (_, c) => store.get(key(ctx, 'baseline:' + id + ':' + c))))).flat().filter(Boolean);
      // Only issues the caller may browse.
      const allowed = await jira.canBrowse(rows.map(r => r[0]));
      return { baseline: entry, rows: rows.filter(r => allowed.has(r[0])) };
    },
    async deleteBaseline(ctx, { id }) {
      const list = (await store.get(key(ctx, 'baselines'))) ?? [], entry = list.find(b => b.id === id);
      if (!entry) return { baselines: list };
      if (entry.by !== ctx.accountId) await needAdmin(ctx);
      await store.set(key(ctx, 'baselines'), list.filter(b => b !== entry));
      for (let c = 0; c < entry.chunks; c++) await store.delete(key(ctx, 'baseline:' + id + ':' + c));
      return { baselines: list.filter(b => b !== entry) };
    },

    async saveView(ctx, { view }) {
      if (JSON.stringify(view ?? null).length > 4000) throw new UserError('That view is too large to save.');
      await store.set('u:' + ctx.accountId + ':view', view);
      return {};
    }
  };

  /** Resolver entry: errors meant for the user come back as { error, code }; others are logged. */
  async function handle(name, ctx, payload = {}) {
    try {
      if (!Object.hasOwn(api, name)) throw new UserError('Unknown request.');
      needProject(ctx);
      return await api[name](ctx, payload);
    } catch (e) {
      if (e instanceof UserError) return { error: e.message, code: e.code };
      console.error(name, e);
      return { error: 'Something went wrong. Nothing was changed by the failed step; try again.' };
    }
  }
  return { ...api, handle };
}

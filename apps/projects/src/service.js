// Delivery Hub Projects backend. Storage and Jira are injected so the same code runs in Forge and in the local preview.
// Jira is always called as the signed-in user, so Jira's permissions and issue security decide what a user sees and changes.
// Storage keys per project p: 'p:<id>:settings', ':rev' (plan revision), ':rev-claim:N' (save claims),
// ':baselines' (list), ':baseline:<baselineId>:<chunk>', ':load' (what its people are planned for, read by other plans;
// 'load:projects' lists the projects that published one). Per user: 'u:<accountId>:view'.
import { toPlan, toRaid, toExternal, externalLinks, issueFields, PROPERTY, RAID_LABELS, MAX_DESCRIPTION, changes, changeCount } from './jira-map.js';
import { DEFAULT_CALENDAR, DAY_MS, createCalendar } from './scheduler/calendar.js';
import { schedule } from './scheduler/schedule.js';
import { createOrg, MAX_DOC, bytes, isIso } from './org.js';
import { saveAll, CHUNK } from './save.js';
import { absenceMap, publishedLoad } from './scheduler/resources.js';

import { UserError } from './errors.js';
import { importExternal, bumpRev } from './ingest.js';
export { UserError };

const ACCOUNT = /^[\w:-]{1,128}$/;
export const SYNC_QUIET = 10 * 60000;
const MAX_AUDIT_PARTS = 20;
const MAX_ISSUES = 5000, MAX_BASELINES = 11, BASELINE_CHUNK = 2000, MAX_CLOSED = 100;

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
  const teamDateField = s.teamDateField ?? 'auto';
  if (!/^(auto|customfield_\d+)?$/.test(teamDateField) || (teamDateField && teamDateField === s.startField)) fail('Choose a separate Jira field for Team date.');
  const scheduleFrom = s.scheduleFrom === 'finish' ? 'finish' : 'start', projectFinish = s.projectFinish || null;
  if (scheduleFrom === 'finish' && !(isIso(projectFinish) && projectFinish > s.projectStart)) fail('Scheduling from a finish date needs a finish date after the project start.');
  const priority = s.priority ?? 500, budget = s.budget ?? null;
  if (!(Number.isInteger(priority) && priority >= 0 && priority <= 1000)) fail('Project priority is a whole number from 0 to 1000.');
  if (budget !== null && !(Number.isFinite(budget) && budget >= 0)) fail('The budget must be zero or more.');
  const rules = s.healthRules ?? null;
  if (rules !== null && !(Array.isArray(rules) && rules.length <= 30 && rules.every(r => r && /^\w+$/.test(r.metric) && ['<', '<=', '>', '>='].includes(r.op) && Number.isFinite(r.value) && ['amber', 'red'].includes(r.status) && String(r.label ?? '').length <= 100))) fail('Each health rule needs a metric, a comparison, a value and amber or red.');
  return { projectStart: s.projectStart, calendar: { week: cal.week, dayStart: cal.dayStart, dayMinutes: cal.dayMinutes, holidays: [...new Set(cal.holidays)].sort() }, jql: s.jql.trim(), linkType: s.linkType, startField: s.startField ?? null, taskType: s.taskType ?? null, milestoneType: s.milestoneType ?? null,
    scheduleFrom, projectFinish, teamDateField, priority, budget, requireApproval: s.requireApproval === true, healthRules: rules, costCode: String(s.costCode ?? '').slice(0, 60), autoSync: s.autoSync === true, showPage: s.showPage === true, notifyDateChanges: s.notifyDateChanges === true };
}

/** Plain text of an Atlassian document (description, comment): paragraphs and list items on their own lines. */
export function adfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') return node.attrs?.text ?? '@someone';
  const inner = (node.content ?? []).map(adfText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'tableRow'].includes(node.type) ? inner.replace(/\n+$/, '') + '\n' : inner;
}
const adfOf = text => ({ type: 'doc', version: 1, content: String(text).split(/\n/).map(line => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })) });

const RAID_KINDS = Object.fromEntries(Object.entries(RAID_LABELS).map(([label, kind]) => [kind, label]));
const sized = (v, what) => { if (bytes(v) > MAX_DOC) throw new UserError(what + ' is too large to store.'); return v; };

function checkRaid(r) {
  const n = (v, lo, hi) => v == null || v === '' ? null : Number.isInteger(Number(v)) && v >= lo && v <= hi ? Number(v) : (() => { throw new UserError('Probability and impact are 1 to 5.'); })();
  const money = v => (v == null || v === '' ? null : Number.isFinite(Number(v)) && v >= 0 ? Number(v) : (() => { throw new UserError('Cost and days must be zero or more.'); })());
  return { probability: n(r.probability, 1, 5), impact: n(r.impact, 1, 5), mitigation: String(r.mitigation ?? '').slice(0, 2000), cost: money(r.cost), days: money(r.days),
    tasks: (Array.isArray(r.tasks) ? r.tasks : []).filter(t => /^\d+$/.test(String(t))).slice(0, 50).map(String) };
}

/** `appJira` acts as the app: imported hours are written with it (Jira logs time only as the caller). */
export function createService({ store, jira, appJira = jira }) {
  const key = (ctx, k) => 'p:' + ctx.projectId + ':' + k;
  const org = createOrg({ store, jira, setAvailable: (id, on) => setAvailable(id, on) });
  const needProject = ctx => { if (!/^\d+$/.test(String(ctx.projectId ?? ''))) throw new UserError('Open the planner from a Jira project.'); };

  /**
   * A project added to (or removed from) the portfolio's programs: the app's settings page, issue panel and Project plan tab appear (or hide) there.
   * Written as the app, so a portfolio manager need not administer the project.
   */
  async function setAvailable(projectId, on) {
    const ctx = { projectId: String(projectId) };
    return org.alone(key(ctx, 'settings'), async () => {
      await appJira.setProjectProperty(ctx.projectId, 'pmplanner-available', { enabled: on });
      await writePage(ctx, on);
      await store.set(key(ctx, 'settings'), { ...(await settingsOf(ctx)), showPage: on });
    });
  }

  async function writePage(ctx, enabled) {
    const client = (await ctx.projectAdmin?.()) ? jira : appJira;
    await client.setProjectProperty(ctx.projectId, 'pmplanner-page', { enabled });
  }

  async function dateFields(settings) {
    if (settings.teamDateField != null && settings.teamDateField !== 'auto') return settings;
    const fields = await jira.fields().catch(() => []);
    const found = fields.filter(f => /^customfield_\d+$/.test(f.id) && f.id !== settings.startField && f.schema?.type === 'date' && f.name?.trim().toLowerCase() === 'team date');
    return { ...settings, teamDateField: found.length === 1 ? found[0].id : '' };
  }

  async function changedTeamDates(ctx, proposals, settings) {
    const { teamDateField } = await dateFields(settings);
    if (!teamDateField || !Array.isArray(proposals) || proposals.length > 100 || proposals.some(p => !/^\d+$/.test(p.id) || !isIso(p.date))) {
      throw new UserError('The Team date field or proposal is unavailable. Reopen the plan to check the latest dates.');
    }
    const issues = await jira.issuesById(proposals.map(p => p.id), ['project', teamDateField]);
    const current = new Map(issues.filter(i => String(i.fields?.project?.id) === String(ctx.projectId)).map(i => [String(i.id), i.fields[teamDateField]]));
    return proposals.filter(p => current.get(p.id) !== p.date).map(p => p.id);
  }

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
  /** Store what this plan's people are planned for. Skips the write when nothing changed. */
  async function writeLoad(ctx, projectKey, runs) {
    const ok = runs && typeof runs === 'object' && !Array.isArray(runs) && Object.keys(runs).length <= 2000 &&
      Object.entries(runs).every(([id, list]) => /^[\w:.-]{1,128}$/.test(id) && Array.isArray(list) && list.every(x => Array.isArray(x) && x.length === 3 && isIso(x[0]) && isIso(x[1]) && x[1] >= x[0] && Number.isFinite(x[2]) && x[2] > 0 && x[2] <= 14400));
    if (!ok) throw new UserError('The published load is not valid.');
    const old = await store.get(key(ctx, 'load')), projKey = /^[A-Z][A-Z0-9_]{0,49}$/.test(String(projectKey ?? '')) ? projectKey : old?.key ?? null;
    if (old && old.key === projKey && JSON.stringify(old.runs) === JSON.stringify(runs)) return;
    await store.set(key(ctx, 'load'), sized({ key: projKey, at: new Date().toISOString(), runs }, 'This plan\'s resource load'));
    // shortcut: two first-time publishes at the same moment can drop one from the list until its next open or save; use a storage query if that matters.
    const list = (await store.get('load:projects')) ?? [];
    if (!list.includes(String(ctx.projectId))) await store.set('load:projects', [...list, String(ctx.projectId)]);
  }
  const auditPart = (ctx, day, n) => key(ctx, 'audit:' + day + (n > 1 ? ':' + n : ''));
  /** Write the scenario list. Published and rejected ones are history: only the newest MAX_CLOSED are kept (with their changes), so the list fits one storage value. */
  async function setScenarios(ctx, list) {
    const closed = list.filter(x => x.status === 'published' || x.status === 'rejected').sort((a, b) => ((a.decidedAt ?? a.at) < (b.decidedAt ?? b.at) ? -1 : 1));
    const drop = new Set(closed.slice(0, Math.max(0, closed.length - MAX_CLOSED))), next = list.filter(x => !drop.has(x));
    await store.set(key(ctx, 'scenarios'), sized(next, 'The list of scenarios and change requests'));
    for (const x of drop) await store.delete(key(ctx, 'scenario:' + x.id));
    return next;
  }
  /**
   * "Require approval": people who are not project admins hand in a change request, which a project admin publishes; the background sync may save.
   * Checked by beginSave and by each write chunk, which can be called without it.
   */
  async function needSaveRight(ctx) {
    if (ctx.accountId !== 'app' && (await settingsOf(ctx)).requireApproval && !(await ctx.canAdmin())) throw new UserError('This project requires approval: submit your changes for approval, and a project admin publishes them.');
  }
  /** Refuses ids that are not issues of this project (the browser could send any id). */
  async function needPlanIssues(ctx, ids) {
    if (!ids.length || !ids.every(id => /^\d+$/.test(String(id)))) throw new UserError('Not a Jira issue.');
    for (let i = 0; i < ids.length; i += 100) {
      const found = await jira.issuesById(ids.slice(i, i + 100).map(String), ['project']);
      const ok = new Set(found.filter(x => String(x.fields?.project?.id) === String(ctx.projectId)).map(x => String(x.id)));
      if (ids.slice(i, i + 100).some(id => !ok.has(String(id)))) throw new UserError('That issue is not in this project, or you cannot see it.');
    }
  }
  async function needAdmin(ctx) {
    if (!(await ctx.canAdmin())) throw new UserError('Only administrators of this Jira project can change its planner settings.');
  }

  async function searchAll(settings, ctx, and = '', fields = issueFields(settings)) {
    const jql = 'project = ' + ctx.projectId + (settings.jql ? ' AND (' + settings.jql + ')' : '') + and + ' ORDER BY key ASC';
    // Ids first (Jira lists up to 5,000 a page when only ids are asked for), then the issues, 100 per request and a few requests at a time.
    const ids = [];
    let nextPageToken;
    do {
      const page = await jira.search({ jql, fields: ['id'], maxResults: MAX_ISSUES, ...(nextPageToken ? { nextPageToken } : {}) });
      ids.push(...(page.issues ?? []).map(i => String(i.id)));
      nextPageToken = page.isLast === false || page.nextPageToken ? page.nextPageToken : undefined;
    } while (nextPageToken && ids.length < MAX_ISSUES);
    const wanted = ids.slice(0, MAX_ISSUES), read = await pool(Array.from({ length: Math.ceil(wanted.length / 100) }, (_, i) => wanted.slice(i * 100, (i + 1) * 100)), 5, part => jira.issuesById(part, fields));
    const bad = read.find(r => !r.ok);
    if (bad) throw new UserError(bad.error);
    const byId = new Map(read.flatMap(r => r.value).map(i => [String(i.id), i]));
    // The scope filter is free JQL: "x) OR (project = Y" would pull in another project's issues, which a save or sync then rewrites.
    const issues = wanted.map(id => byId.get(id)).filter(i => i && String(i.fields?.project?.id) === String(ctx.projectId));
    return { issues, truncated: ids.length >= MAX_ISSUES && !!nextPageToken };
  }

  /** People who can be assigned issues in the project: [{ accountId, name }]. A plan still opens when Jira refuses the list. */
  async function projectPeople(ctx) {
    try {
      return (await jira.assignableUsers(ctx.projectId)).filter(u => u.active !== false && u.accountType !== 'app').map(u => ({ accountId: u.accountId, name: u.displayName ?? u.accountId }));
    } catch (e) { console.error('assignableUsers', e); return []; }
  }

  const api = {
    async getPlan(ctx) {
      const settings = await settingsOf(ctx);
      const readSettings = await dateFields(settings);
      const [{ issues, truncated }, rev, baselines, view, canAdmin] = await Promise.all([searchAll(readSettings, ctx), revOf(ctx), store.get(key(ctx, 'baselines')), store.get('u:' + ctx.accountId + ':view'), ctx.canAdmin()]);
      const { tasks, links } = toPlan(issues, readSettings), cal = createCalendar(settings.calendar, settings.projectStart);
      // Predecessors in other projects are read (as the user, so only browsable ones) and shown as fixed tasks.
      const ext = externalLinks(issues, settings), extIds = [...new Set(ext.map(l => l.from))].slice(0, 200);
      const extIssues = [];
      // Read by id, 100 at a time: issues the user may not see are left out, where a search naming them would fail as a whole.
      for (let i = 0; i < extIds.length; i += 100) extIssues.push(...(await jira.issuesById(extIds.slice(i, i + 100), ['summary', 'status', 'duedate', ...(settings.startField ? [settings.startField] : [])])));
      const externals = extIssues.map(i => toExternal(i, settings, cal)), seen = new Set(externals.map(t => t.id));
      const [scenarios, sharedViews, directory, people, importPeople] = await Promise.all([store.get(key(ctx, 'scenarios')), store.get(key(ctx, 'views')), org.directory(ctx, new Set(tasks.flatMap(t => (t.assignments ?? []).map(a => a.resource)))), projectPeople(ctx), store.get(key(ctx, 'import-people'))]);
      return { rev, settings, projectKey: ctx.projectKey, teamDateAvailable: !!readSettings.teamDateField, people, importPeople: importPeople ?? {}, plan: { projectStart: settings.projectStart, calendar: settings.calendar, scheduleFrom: settings.scheduleFrom, projectFinish: settings.projectFinish, tasks: [...tasks, ...externals], links: [...links, ...ext.filter(l => seen.has(l.from))] },
        raid: toRaid(issues), baselines: baselines ?? [], view: view ?? null, sharedViews: sharedViews ?? [], scenarios: scenarios ?? [], ...directory, canAdmin, truncated };
    },

    /**
     * Issue panel: one issue as the plan last saved it (Jira dates, planning property, dependency keys), without reading the whole plan.
     * The issue comes from Forge's context; Jira's search (as the user) checks it may be seen and is in this plan's scope.
     */
    /** A planned issue's description and newest comments, for the task details. */
    async getNotes(ctx, { id }) {
      await needPlanIssues(ctx, [id]);
      const [fields, comments] = await Promise.all([jira.issueDescription(id), jira.comments(id, 5)]);
      return { description: adfText(fields.description).trim(), comments: comments.map(c => ({ author: c.author?.displayName ?? '', created: c.created, text: adfText(c.body).trim() })) };
    },
    async addComment(ctx, { id, text }) {
      text = String(text ?? '').trim();
      if (!text || text.length > 5000) throw new UserError('Write a comment of up to 5,000 characters.');
      await needPlanIssues(ctx, [id]);
      await jira.addComment(id, adfOf(text));
      return { ok: true };
    },
    /** After a save: a comment on each issue whose planned dates moved, so Jira tells its watchers. Only when the project turned it on. */
    async noticeDateChanges(ctx, { items }) {
      if (!(await settingsOf(ctx)).notifyDateChanges) return { sent: 0, failed: [] };
      if (!Array.isArray(items) || items.length > CHUNK.notice) throw new UserError('Tell at most ' + CHUNK.notice + ' issues at a time.');
      for (const it of items) for (const d of [it.from?.start, it.from?.due, it.to?.start, it.to?.due]) if (d != null && !isIso(d)) throw new UserError('Dates must be YYYY-MM-DD.');
      await needPlanIssues(ctx, items.map(it => it.id));
      const part = (what, a, b) => (a !== b ? what + ' ' + (a ?? 'none') + ' → ' + (b ?? 'none') : null);
      const results = await pool(items, 5, it => {
        const changes = [part('start', it.from?.start, it.to?.start), part('finish', it.from?.due, it.to?.due)].filter(Boolean);
        return changes.length ? jira.addComment(it.id, adfOf('Planned dates changed in the project plan: ' + changes.join(', ') + '.')) : null;
      });
      return { sent: results.filter(r => r.ok).length, failed: results.map((r, i) => (r.ok ? null : { id: items[i].id, error: r.error })).filter(Boolean) };
    },

    async getIssue(ctx) {
      if (!/^\d+$/.test(String(ctx.issueId ?? ''))) throw new UserError('Open this from a Jira issue.');
      const settings = await dateFields(await settingsOf(ctx));
      const jql = 'project = ' + ctx.projectId + (settings.jql ? ' AND (' + settings.jql + ')' : '') + ' AND id in (' + Number(ctx.issueId) + ')';
      const [{ issues = [] }, { resources }] = await Promise.all([jira.search({ jql, fields: issueFields(settings), properties: [PROPERTY], maxResults: 1 }), org.directory(ctx)]);
      const links = (issues[0]?.fields?.issuelinks ?? []).filter(l => l.type?.name === settings.linkType);
      const keyOf = id => links.find(l => String(l.inwardIssue?.id) === id)?.inwardIssue.key ?? id;
      return { settings, task: toPlan(issues, settings).tasks[0] ?? null, raid: toRaid(issues)[0] ?? null, resources,
        waitsFor: externalLinks(issues, settings).map(l => ({ key: keyOf(l.from), type: l.type, lag: l.lag })), holdsUp: links.filter(l => l.outwardIssue).map(l => l.outwardIssue.key) };
    },

    /** The plan as Jira holds it at revision `rev` (just opened or saved): what its people are planned for, from `runs` (publishedLoad). */
    async publishLoad(ctx, { rev, key: projectKey, runs }) {
      await checkRev(ctx, rev);
      await writeLoad(ctx, projectKey, runs);
      return { ok: true };
    },

    /** What other plans published, from today on. Only keys and hours per person, never their tasks. */
    async getLoadElsewhere(ctx) {
      const today = new Date().toISOString().slice(0, 10), ids = ((await store.get('load:projects')) ?? []).filter(id => id !== String(ctx.projectId));
      const docs = await Promise.all(ids.map(id => store.get('p:' + id + ':load')));
      return { loads: docs.filter(Boolean).map(d => ({ key: d.key, runs: Object.fromEntries(Object.entries(d.runs).map(([id, runs]) => [id, runs.filter(r => r[1] >= today)]).filter(([, runs]) => runs.length)) })) };
    },

    /** Start a save: only one of two saves from the same revision wins. Returns the new revision the chunks must carry. */
    async beginSave(ctx, { rev }) {
      await needSaveRight(ctx);
      await checkRev(ctx, rev);
      if (!(await store.claim(key(ctx, 'rev-claim:' + (rev + 1))))) throw new UserError('Someone else is saving this plan right now. Reload and try again.', 'stale');
      await store.set(key(ctx, 'rev'), rev + 1);
      return { rev: rev + 1 };
    },

    async createIssues(ctx, { rev, items }) {
      await Promise.all([checkRev(ctx, rev), needSaveRight(ctx)]);
      if (!Array.isArray(items) || items.length > CHUNK.create) throw new UserError('Create at most ' + CHUNK.create + ' issues at a time.');
      const settings = await settingsOf(ctx), types = await jira.issueTypes(ctx.projectId);
      const typeOf = want => types.find(t => t.id === want) ?? types.find(t => !t.subtask && t.name === 'Task') ?? types.find(t => !t.subtask);
      const task = typeOf(settings.taskType), milestone = typeOf(settings.milestoneType ?? settings.taskType);
      if (!task) throw new UserError('This project has no issue type for tasks.');
      for (const i of items) {
        if (typeof i.tmp !== 'string' || !/^new:[\w:.-]{1,80}$/.test(i.tmp)) throw new UserError('Not a new task.');
        if (i.assignee != null && !ACCOUNT.test(String(i.assignee))) throw new UserError('Not a Jira account.');
        if (i.description != null && (typeof i.description !== 'string' || i.description.length > MAX_DESCRIPTION)) throw new UserError('A description is at most ' + MAX_DESCRIPTION + ' characters.');
      }
      // Each issue carries its task's temporary id, so findCreated can find it when this call times out after Jira created it.
      const fieldsOf = (i, withAssignee) => ({
        fields: { project: { id: String(ctx.projectId) }, issuetype: { id: (i.milestone ? milestone : task).id }, summary: String(i.name ?? '').slice(0, 255) || 'New task',
          ...(i.description ? { description: adfOf(i.description) } : {}), ...(withAssignee && i.assignee ? { assignee: { accountId: String(i.assignee) } } : {}) },
        properties: [{ key: PROPERTY, value: { v: 1, tmp: i.tmp } }]
      });
      const ids = {}, failed = [], warnings = [];
      const create = async (list, withAssignee) => {
        const res = await jira.createIssues(list.map(i => fieldsOf(i, withAssignee))), refused = [];
        // Jira returns created issues in request order, skipping failed elements.
        const failedAt = new Map((res.errors ?? []).map(e => [e.failedElementNumber, e.elementErrors ?? {}]));
        let k = 0;
        list.forEach((item, n) => {
          const err = failedAt.get(n);
          if (!err) { const issue = res.issues[k++]; ids[item.tmp] = String(issue.id); ids[item.tmp + ':key'] = issue.key; return; }
          if (withAssignee && item.assignee && Object.keys(err.errors ?? {}).every(f => f === 'assignee')) return refused.push(item);
          failed.push({ tmp: item.tmp, error: Object.values(err.errors ?? {}).join(' ') || (err.errorMessages ?? []).join(' ') || 'Jira refused it.' });
        });
        return refused;
      };
      // People Jira will not assign here (no "Assignable user" right) do not stop the issue: it is created unassigned.
      const refused = await create(items, true);
      if (refused.length) {
        await create(refused, false);
        for (const i of refused) if (ids[i.tmp]) warnings.push({ tmp: i.tmp, error: 'Created without an assignee: Jira does not let this person be assigned issues in the project.' });
      }
      return { ids, failed, warnings };
    },

    /**
     * Issues an earlier save created but never heard back about (the call timed out after Jira created them): issues of this project
     * the caller reported in the last 3 hours that still carry a task's temporary id. Returns { found: [{ tmp, id, key }] }.
     */
    async findCreated(ctx) {
      const jql = 'project = ' + ctx.projectId + ' AND reporter = currentUser() AND created >= -180m ORDER BY created DESC', found = [];
      for (let nextPageToken, n = 0; n < 20; n++) {
        const page = await jira.search({ jql, fields: ['summary'], properties: [PROPERTY], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) });
        for (const i of page.issues ?? []) { const tmp = i.properties?.[PROPERTY]?.tmp; if (typeof tmp === 'string' && tmp.startsWith('new:')) found.push({ tmp, id: String(i.id), key: i.key }); }
        nextPageToken = page.nextPageToken;
        if (!nextPageToken || page.isLast) break;
      }
      return { found };
    },

    /** This project's choices of who each name in an imported file is: { name: account or resource id | null }. */
    async saveImportPeople(ctx, { map }) {
      await needSaveRight(ctx);
      const entries = Object.entries(map ?? {});
      if (entries.length > 500 || !entries.every(([n, id]) => n.length <= 200 && (id === null || /^[\w:.-]{1,128}$/.test(String(id))))) throw new UserError('Too many names, or not a person.');
      const merged = { ...(await store.get(key(ctx, 'import-people'))), ...Object.fromEntries(entries) };
      await store.set(key(ctx, 'import-people'), sized(Object.fromEntries(Object.entries(merged).slice(-2000)), 'The list of matched people'));
      return { ok: true };
    },

    async updateIssues(ctx, { rev, items }) {
      await Promise.all([checkRev(ctx, rev), needSaveRight(ctx)]);
      if (!Array.isArray(items) || items.length > CHUNK.update) throw new UserError('Update at most ' + CHUNK.update + ' issues at a time.');
      // Silent edits are for project admins (and the app); others go straight to a normal edit.
      const [settings, quiet] = await Promise.all([settingsOf(ctx), ctx.accountId === 'app' || ctx.canAdmin()]);
      const reviewed = items.filter(it => it.proposedDate != null).map(it => ({ id: it.id, date: it.proposedDate }));
      const changed = new Set(reviewed.length ? await changedTeamDates(ctx, reviewed, settings) : []);
      const results = await pool(items, 5, async item => {
        if (!/^\d+$/.test(String(item.id))) throw new UserError('Not a Jira issue.');
        if (changed.has(item.id) || (item.proposedDate != null && item.proposedDate !== item.due)) throw new UserError('The proposed Team date changed. Reopen the plan and review the latest date.');
        for (const d of [item.start, item.due]) if (d != null && !isIso(d)) throw new UserError('Dates must be YYYY-MM-DD.');
        if (bytes(item.property ?? null) > 30000) throw new UserError('Too much planning data on one issue.');
        const fields = { duedate: item.due ?? null };
        if (item.name != null) { if (!String(item.name).trim()) throw new UserError('A task needs a name.'); fields.summary = String(item.name).slice(0, 255); }
        if (settings.startField) fields[settings.startField] = item.start ?? null;
        const edit = f => jira.editIssue(item.id, { fields: f, properties: [{ key: PROPERTY, value: item.property }] }, { quiet });
        if (!('assignee' in item)) return edit(fields);
        if (item.assignee != null && !ACCOUNT.test(String(item.assignee))) throw new UserError('Not a Jira account.');
        // A refused assignee must not cost the dates: save without it and say so.
        try { await edit({ ...fields, assignee: item.assignee ? { accountId: String(item.assignee) } : null }); } catch (e) {
          await edit(fields);
          return { warning: 'Saved without changing the assignee: ' + (e.message || 'Jira refused it.') };
        }
      });
      // The app's own read-only fields (Schedule status, Total slack) for JQL, on the issues the user just edited.
      const published = items.filter((it, i) => results[i].ok && it.property?.pub).map(it => ({ id: it.id, ...it.property.pub }));
      let warning;
      if (published.length && jira.setPlanFields) await jira.setPlanFields(published).catch(e => { console.error('setPlanFields', e); warning = 'Dates were saved, but the Schedule status and Total slack fields were not updated.'; });
      const warnings = results.map((r, i) => (r.ok && r.value?.warning ? { id: items[i].id, key: items[i].key, error: r.value.warning } : null)).filter(Boolean);
      return { failed: results.map((r, i) => (r.ok ? null : { id: items[i].id, key: items[i].key, error: r.error })).filter(Boolean), warnings, ...(warning ? { warning } : {}) };
    },

    async linkIssues(ctx, { rev, add = [], remove = [] }) {
      await Promise.all([checkRev(ctx, rev), needSaveRight(ctx)]);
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

    getSettings: async ctx => ({ settings: await settingsOf(ctx), canAdmin: await ctx.canAdmin(), sync: (await store.get(key(ctx, 'sync'))) ?? null }),
    async saveSettings(ctx, { settings }) {
      await needAdmin(ctx);
      const next = validateSettings(settings ?? {}, await settingsOf(ctx));
      // The Project plan tab's display condition reads this project property; written first so a refusal leaves the settings unchanged.
      // App managers who are not project admins may not write project properties in Jira, so the app writes it for them.
      await writePage(ctx, next.showPage);
      await store.set(key(ctx, 'settings'), next);
      // The background job only visits projects that opted in.
      const synced = (await store.get('sync:projects')) ?? [], id = String(ctx.projectId);
      const list = next.autoSync ? [...new Set([...synced, id])] : synced.filter(x => x !== id);
      if (list.length !== synced.length) await store.set('sync:projects', list);
      return { settings: next };
    },
    async sharePlanRoute(ctx, { path }) {
      const match = /^\/jira\/[a-z-]+\/projects\/([A-Z][A-Z0-9_]*)\/apps\/([\w-]+)\/([\w-]+)\/?$/.exec(path);
      if (!match || match[1] !== ctx.projectKey || match[2] !== ctx.appId || match[3] !== ctx.environmentId) return {};
      if (await store.get(key(ctx, 'route')) === path) return {};
      if (!(await jira.canBrowseProject(ctx.projectId)) || !(await settingsOf(ctx)).showPage) return {};
      await appJira.setProjectProperty(ctx.projectId, 'pmplanner-route', { path });
      await store.set(key(ctx, 'route'), path);
      return {};
    },
    async checkTeamDates(ctx, { proposals }) {
      return { changed: await changedTeamDates(ctx, proposals, await settingsOf(ctx)) };
    },
    async getTeamDates(ctx) {
      const settings = await dateFields(await settingsOf(ctx)), field = settings.teamDateField;
      if (!field) throw new UserError('Choose a Jira Team date field in the Project plan settings.');
      const { issues } = await searchAll(settings, ctx, '', ['project', field]);
      return { dates: issues.map(i => [String(i.id), isIso(i.fields[field]) ? i.fields[field] : null]) };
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
      if (!Array.isArray(rows) || rows.length > MAX_ISSUES || !rows.every(r => Array.isArray(r) && r.length <= 6 && /^\d+$/.test(r[0]) && isIso(r[1]) && isIso(r[2]) && r.slice(3).every(Number.isFinite))) throw new UserError('The baseline could not be read.');
      // Rows are [id, start, finish, duration, cost]. Cost only from callers who see costs (others computed it without rates, so 0 is no budget);
      // work is dropped: with cost it gives away a person's rate.
      const width = (await org.roles(ctx)).seeCosts ? 5 : 4;
      rows = rows.map(r => r.slice(0, width));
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
      // Only issues the caller may browse; costs only for callers who see costs (older rows also carry work: never returned).
      const [allowed, { seeCosts }] = await Promise.all([jira.canBrowse(rows.map(r => r[0])), org.roles(ctx)]);
      return { baseline: entry, rows: rows.filter(r => allowed.has(r[0])).map(r => r.slice(0, seeCosts ? 5 : 4)) };
    },
    async deleteBaseline(ctx, { id }) {
      const list = (await store.get(key(ctx, 'baselines'))) ?? [], entry = list.find(b => b.id === id);
      if (!entry) return { baselines: list };
      if (entry.by !== ctx.accountId) await needAdmin(ctx);
      await store.set(key(ctx, 'baselines'), list.filter(b => b !== entry));
      for (let c = 0; c < entry.chunks; c++) await store.delete(key(ctx, 'baseline:' + id + ':' + c));
      return { baselines: list.filter(b => b !== entry) };
    },

    async approveBaseline(ctx, { id, approved = true }) {
      await needAdmin(ctx);
      const list = (await store.get(key(ctx, 'baselines'))) ?? [];
      if (!list.some(b => b.id === id)) throw new UserError('That baseline was deleted.');
      const next = list.map(b => (b.id === id ? { ...b, approvedBy: approved ? ctx.accountId : null, approvedAt: approved ? new Date().toISOString() : null } : b));
      await store.set(key(ctx, 'baselines'), next);
      return { baselines: next };
    },

    /** The user's columns, zoom and named views (formula columns and grouping included). */
    async saveView(ctx, { view }) {
      if (JSON.stringify(view ?? null).length > 20000) throw new UserError('That view is too large to save.');
      await store.set('u:' + ctx.accountId + ':view', view);
      return {};
    },
    async saveSharedViews(ctx, { views }) {
      await needAdmin(ctx);
      if (!Array.isArray(views) || views.length > 30) throw new UserError('Keep at most 30 shared views.');
      // Formula names become column headers, which the chart renders as HTML.
      const formulaNames = v => [...(Array.isArray(v?.columns) ? v.columns : []), ...(Array.isArray(v?.formulas) ? v.formulas.map(f => 'f:' + f?.name) : [])].filter(n => String(n).startsWith('f:'));
      if (!views.every(v => formulaNames(v).every(n => /^f:[\w ]{1,30}$/.test(n)))) throw new UserError('Name formula columns with letters, digits and spaces only.');
      await store.set(key(ctx, 'views'), sized(views, 'The shared views'));
      return { sharedViews: views };
    },

    // ---- what-if scenarios: a named list of edit commands on top of the plan; nothing reaches Jira until published ----
    async saveScenario(ctx, { scenario }) {
      const list = (await store.get(key(ctx, 'scenarios'))) ?? [], old = list.find(x => x.id === scenario?.id);
      const name = String(scenario?.name ?? '').trim().slice(0, 80);
      if (!name || !Array.isArray(scenario.cmds)) throw new UserError('A scenario needs a name and its changes.');
      const teamDates = scenario.teamDates ?? [];
      if (!Array.isArray(teamDates) || teamDates.length > MAX_ISSUES || teamDates.some(p => !/^\d+$/.test(p?.id) || !isIso(p.date))) throw new UserError('The scenario has invalid Team dates.');
      if (old && old.by !== ctx.accountId && !(await ctx.canAdmin())) throw new UserError('Only its author or a project admin can change this scenario.');
      const status = ['draft', 'submitted'].includes(scenario.status) ? scenario.status : 'draft';
      const meta = { id: old?.id ?? Date.now().toString(36), name, by: old?.by ?? ctx.accountId, at: new Date().toISOString(), baseRev: scenario.baseRev ?? 0, status, count: scenario.cmds.length, note: String(scenario.note ?? '').slice(0, 1000) };
      await store.set(key(ctx, 'scenario:' + meta.id), sized({ cmds: scenario.cmds, base: scenario.base ?? {}, ...(teamDates.length ? { teamDates } : {}) }, 'This scenario'));
      return { scenario: meta, scenarios: await setScenarios(ctx, [...list.filter(x => x.id !== meta.id), meta]) };
    },
    async getScenario(ctx, { id }) {
      const meta = ((await store.get(key(ctx, 'scenarios'))) ?? []).find(x => x.id === id);
      if (!meta) throw new UserError('That scenario was deleted.');
      return { scenario: { ...meta, ...(await store.get(key(ctx, 'scenario:' + id))) } };
    },
    /** Approve or reject a submitted change, or mark one published. Approving and publishing are for project admins. */
    async decideScenario(ctx, { id, decision }) {
      const list = (await store.get(key(ctx, 'scenarios'))) ?? [], meta = list.find(x => x.id === id);
      if (!meta) throw new UserError('That scenario was deleted.');
      if (!['approved', 'rejected', 'published'].includes(decision)) throw new UserError('Unknown decision.');
      await needAdmin(ctx);
      return { scenarios: await setScenarios(ctx, list.map(x => (x.id === id ? { ...x, status: decision, decidedBy: ctx.accountId, decidedAt: new Date().toISOString() } : x))) };
    },
    async deleteScenario(ctx, { id }) {
      const list = (await store.get(key(ctx, 'scenarios'))) ?? [], meta = list.find(x => x.id === id);
      if (!meta) return { scenarios: list };
      if (meta.by !== ctx.accountId) await needAdmin(ctx);
      await store.set(key(ctx, 'scenarios'), list.filter(x => x !== meta));
      await store.delete(key(ctx, 'scenario:' + id));
      return { scenarios: list.filter(x => x !== meta) };
    },

    // ---- change history: who changed which planned values, one storage value per day ('audit:YYYY-MM-DD'; older ones per month,
    // 'audit:YYYY-MM'). 'audit-months' lists both kinds, oldest first. ----
    /**
     * One entry of the change history, under today. A day is one or more stored parts (audit:<day>, then audit:<day>:2…, the count in
     * audit-parts:<day>): a full part continues in the next, so a busy day keeps every entry. One writer at a time per plan.
     */
    appendAudit: (ctx, { summary, changes }) => org.alone(key(ctx, 'audit'), async () => {
      const day = new Date().toISOString().slice(0, 10), parts = (await store.get(key(ctx, 'audit-parts:' + day))) ?? 1;
      const entry = { at: new Date().toISOString(), by: ctx.accountId, summary: String(summary ?? '').slice(0, 300),
        changes: (Array.isArray(changes) ? changes : []).slice(0, 60).map(c => ({ key: String(c.key ?? '').slice(0, 30), field: String(c.field ?? '').slice(0, 30), from: String(c.from ?? '').slice(0, 60), to: String(c.to ?? '').slice(0, 60) })) };
      const next = [entry, ...((await store.get(auditPart(ctx, day, parts))) ?? [])];
      if (bytes(next) <= MAX_DOC) await store.set(auditPart(ctx, day, parts), next);
      else if (parts < MAX_AUDIT_PARTS) { await store.set(auditPart(ctx, day, parts + 1), [entry]); await store.set(key(ctx, 'audit-parts:' + day), parts + 1); }
      else { let cut = next; while (bytes(cut) > MAX_DOC) cut = cut.slice(0, -1); await store.set(auditPart(ctx, day, parts), cut); } // shortcut: past MAX_AUDIT_PARTS a day drops its oldest entries in the last part
      // Read back after writing: a day added by another call at the same moment is kept, not overwritten.
      for (let tries = 0; tries < 3; tries++) {
        const days = (await store.get(key(ctx, 'audit-months'))) ?? [];
        if (days.includes(day)) break;
        await store.set(key(ctx, 'audit-months'), [...days, day].sort());
      }
      return {};
    }),
    async getAudit(ctx, { month }) {
      const months = (await store.get(key(ctx, 'audit-months'))) ?? [], m = month ?? months.at(-1);
      if (!m) return { months, month: null, entries: [] };
      // Newest part first: each part lists its entries newest first.
      const parts = (await store.get(key(ctx, 'audit-parts:' + m))) ?? 1, read = await Promise.all(Array.from({ length: parts }, (_, i) => store.get(auditPart(ctx, m, parts - i))));
      return { months, month: m, entries: read.flatMap(x => x ?? []) };
    },

    /** One page (up to 100 issues) of the project's worklogs; the planner asks again with `nextPageToken` until there is none, so no call runs long. */
    async getActuals(ctx, { pageToken } = {}) {
      if (pageToken != null && (typeof pageToken !== 'string' || pageToken.length > 2000)) throw new UserError('Not a page of worklogs.');
      const out = [];
      {
        const page = await jira.search({ jql: 'project = ' + ctx.projectId + ' AND timespent > 0', fields: ['worklog'], maxResults: 100, ...(pageToken ? { nextPageToken: pageToken } : {}) });
        // Imported hours are logged by the app; the person who charged them is in the worklog's property, which the search leaves out:
        // read for the whole page at once. Issues with more worklogs than the search lists are read per issue, a few at a time.
        const complete = w => (w?.total ?? 0) <= (w?.worklogs ?? []).length;
        const appIds = (page.issues ?? []).filter(i => complete(i.fields?.worklog)).flatMap(i => (i.fields?.worklog?.worklogs ?? []).filter(l => l.author?.accountType === 'app').map(l => String(l.id)));
        const withProps = new Map((appIds.length ? await jira.worklogsById(appIds) : []).map(l => [String(l.id), l]));
        const more = (page.issues ?? []).filter(i => !complete(i.fields?.worklog)), read = await pool(more, 5, i => jira.worklogs(i.id)), full = new Map(more.map((i, n) => [i, read[n]]));
        for (const issue of page.issues ?? []) {
          const w = issue.fields?.worklog ?? {}, r = full.get(issue);
          if (r && !r.ok) throw new UserError(r.error);
          const logs = r ? r.value : (w.worklogs ?? []).map(l => withProps.get(String(l.id)) ?? l);
          for (const l of logs) out.push({ issueId: String(issue.id), accountId: l.properties?.find(x => x.key === PROPERTY)?.value?.person ?? l.author?.accountId ?? '', date: String(l.started ?? '').slice(0, 10), minutes: Math.round((l.timeSpentSeconds ?? 0) / 60) });
        }
        const next = page.isLast === false || page.nextPageToken ? page.nextPageToken : undefined;
        return { actuals: out, ...(next ? { nextPageToken: next } : {}) };
      }
    },

    // ---- RAID log and change requests: Jira issues with a label, details in the issue property ----
    async createRaid(ctx, { kind, name, raid = {} }) {
      const label = RAID_KINDS[kind];
      if (!label) throw new UserError('Choose risk, assumption, issue, dependency or change request.');
      if (!String(name ?? '').trim()) throw new UserError('Give it a short title.');
      const settings = await settingsOf(ctx), types = await jira.issueTypes(ctx.projectId);
      const type = types.find(t => !t.subtask && t.name.toLowerCase() === (kind === 'change' ? 'change request' : kind)) ?? types.find(t => t.id === settings.taskType) ?? types.find(t => !t.subtask && t.name === 'Task') ?? types.find(t => !t.subtask);
      const res = await jira.createIssues([{ fields: { project: { id: String(ctx.projectId) }, issuetype: { id: type.id }, summary: String(name).slice(0, 255), labels: [label] }, properties: [{ key: PROPERTY, value: { v: 1, raid: checkRaid(raid) } }] }]);
      if (!res.issues?.length) throw new UserError('Jira did not create it: ' + JSON.stringify(res.errors?.[0]?.elementErrors ?? {}));
      return { id: String(res.issues[0].id), key: res.issues[0].key };
    },
    /** The RAID log alone, to redraw it after an edit without reading the whole plan again. */
    async getRaid(ctx) {
      const settings = await settingsOf(ctx), types = (await jira.issueTypes(ctx.projectId)).filter(t => /^(risk|change request)$/i.test(t.name)).map(t => t.id);
      // The same items raidKind picks: a RAID label, or an issue type named Risk or Change request (by id: a JQL type name that does not exist is an error).
      const and = ' AND (labels in (' + Object.keys(RAID_LABELS).map(l => '"' + l + '"').join(', ') + ')' + (types.length ? ' OR issuetype in (' + types.join(', ') + ')' : '') + ')';
      return { raid: toRaid((await searchAll(settings, ctx, and)).issues) };
    },
    async updateRaid(ctx, { id, raid }) {
      if (!/^\d+$/.test(String(id))) throw new UserError('Not a Jira issue.');
      await jira.editIssue(String(id), { properties: [{ key: PROPERTY, value: { v: 1, raid: checkRaid(raid) } }] });
      return {};
    },

    /** Stage gate: a project admin approves or rejects a milestone; recorded on the milestone's issue. */
    async decideGate(ctx, { id, decision, note }) {
      await needAdmin(ctx);
      if (!['approved', 'rejected', 'pending'].includes(decision)) throw new UserError('Unknown decision.');
      const gate = { status: decision, by: ctx.accountId, at: new Date().toISOString(), note: String(note ?? '').slice(0, 500) };
      return { gate, rev: await patchProperty(ctx, id, { gate }) };
    },
    /** Issue action "Add to plan": bring an excluded issue back into the plan. */
    async includeIssue(ctx, { id }) {
      await needSaveRight(ctx);
      await patchProperty(ctx, id, { excluded: undefined });
      return {};
    },

    /** Planner upload of TFS work items or charged hours, for this project's issues only. */
    async importExternal(ctx, { payload }) {
      await needAdmin(ctx);
      return importExternal({ jira: appJira, store, resources: await org.lists.get('org:resources'), payload, projectId: ctx.projectId });
    },

    ...org.projectApi(needAdmin)
  };

  /** Web trigger import (any project the app can see); errors come back as { error }. */
  async function importFromHook(payload) {
    try { return await importExternal({ jira, store, resources: await org.lists.get('org:resources'), payload }); } catch (e) {
      if (e instanceof UserError) return { error: e.message };
      console.error('importFromHook', e);
      return { error: 'Something went wrong; the records before the failure were imported, so sending the same data again is safe.' };
    }
  }

  const APP_CTX = projectId => ({ projectId, accountId: 'app', canAdmin: async () => false, isSiteAdmin: async () => false });

  /** A Jira event touched this project: remember it, if the project uses background sync. */
  async function noteChange(projectId) {
    if (((await store.get('sync:projects')) ?? []).includes(projectId)) await store.set('p:' + projectId + ':dirty', Date.now());
  }

  /**
   * Background sync of one plan, as the app: reschedule with what Jira holds now (new issues, links, done work, estimates
   * of unplanned issues) and publish the dates and fields that differ. Same revision guard and chunks as a user's save.
   * `dirty`: the changed marker as read before the sync.
   */
  async function syncPlan(projectId, dirty) {
    const ctx = APP_CTX(projectId), settings = await settingsOf(ctx);
    if (!settings.autoSync) return { skipped: true };
    const res = await api.getPlan(ctx), options = { absences: absenceMap(res.resources) }, result = schedule(res.plan, options);
    const pending = changes(res.plan, res.plan, result), count = changeCount(pending);
    await writeLoad(ctx, null, publishedLoad(res.plan, result, new Date().toISOString().slice(0, 10))).catch(e => console.error('writeLoad', projectId, e));
    let out = { failed: [] };
    if (count) {
      const call = async (name, payload) => { const r = await handle(name, ctx, payload); if (r?.error) throw Object.assign(new Error(r.error), { code: r.code }); return r; };
      out = await saveAll({ call, rev: res.rev, loaded: res.plan, plan: res.plan, options });
      await api.appendAudit(ctx, { summary: 'Background sync: ' + pending.update.length + ' issues republished' + (out.failed.length ? ', ' + out.failed.length + ' refused' : ''), changes: pending.update.slice(0, 60).map(u => ({ key: u.key, field: 'finish', from: res.plan.tasks.find(t => t.id === u.id)?.jira?.due ?? '', to: u.due ?? '' })) });
    }
    const status = { at: new Date().toISOString(), updated: count ? pending.update.length - out.failed.length : 0, failed: out.failed.slice(0, 20) };
    await store.set(key(ctx, 'sync'), status);
    // A change noted while the sync ran keeps its marker, so the next run picks it up.
    if ((await store.get(key(ctx, 'dirty'))) === dirty) await store.delete(key(ctx, 'dirty'));
    return status;
  }

  /** Visit plans that changed since their last sync, or were not synced for a day, longest unsynced first; stop before `deadline` (ms). */
  async function syncDue({ deadline = Infinity, now = Date.now() } = {}) {
    const done = [], ids = (await store.get('sync:projects')) ?? [];
    const lastOf = new Map(await Promise.all(ids.map(async id => [id, (await store.get('p:' + id + ':sync'))?.at ?? ''])));
    for (const id of [...ids].sort((a, b) => (lastOf.get(a) < lastOf.get(b) ? -1 : 1))) {
      if (Date.now() > deadline) break;
      const dirty = await store.get('p:' + id + ':dirty'), last = lastOf.get(id);
      if (!dirty && last && now - Date.parse(last) < DAY_MS) continue;
      // A save in progress keeps marking its plan changed (its own Jira edits): wait until the plan is quiet, so the sync never takes a running save's revision.
      if (dirty && now - dirty < SYNC_QUIET) continue;
      try { done.push({ id, ...(await syncPlan(id, dirty)) }); } catch (e) { console.error('syncPlan', id, e); await store.set('p:' + id + ':sync', { at: new Date().toISOString(), error: e.message }); }
    }
    return { synced: done };
  }

  /**
   * Change some fields of one issue's planning property, keeping the rest. The issue must be in this project and visible to the caller.
   * Returns the plan's new revision: open planners must reload before they save over it.
   */
  async function patchProperty(ctx, id, patch) {
    if (!/^\d+$/.test(String(id))) throw new UserError('Not a Jira issue.');
    const issue = (await jira.search({ jql: 'project = ' + ctx.projectId + ' AND id in (' + Number(id) + ')', fields: ['summary'], properties: [PROPERTY], maxResults: 1 })).issues?.[0];
    if (!issue) throw new UserError('That issue is not in this project or not visible to you.');
    const value = { ...(issue.properties?.[PROPERTY] ?? { v: 1 }), ...patch };
    for (const k of Object.keys(value)) if (value[k] === undefined) delete value[k];
    const rev = await bumpRev(store, ctx.projectId);
    await jira.editIssue(String(issue.id), { properties: [{ key: PROPERTY, value }] });
    return rev;
  }

  /**
   * Plans of several projects for the portfolio page and the dashboard gadget, read as the user.
   * Projects the caller cannot browse are left out. Returns [{ id, settings, plan, raid, baseline (latest approved, else latest),
   * external (links from issues of other projects: what this plan waits for) }].
   */
  async function getProjectsData(ctx, { ids }) {
    if (!Array.isArray(ids) || ids.length > 40 || !ids.every(id => /^\d+$/.test(String(id)))) throw new UserError('Choose up to 40 projects.');
    const out = [];
    for (const id of ids) {
      // The portfolio shows costs by site-wide role only; the page's own canAdmin is about no project, so it must not be asked for this one.
      const pctx = { ...ctx, projectId: String(id), canAdmin: async () => false };
      if (!(await jira.canBrowseProject(pctx.projectId))) continue;
      const settings = await settingsOf(pctx), { issues } = await searchAll(settings, pctx), { tasks, links } = toPlan(issues, settings);
      const baselines = (await store.get(key(pctx, 'baselines'))) ?? [], pick = baselines.filter(b => b.approvedBy).at(-1) ?? baselines.at(-1);
      const baseline = pick ? (await api.getBaseline(pctx, { id: pick.id })).rows : null;
      out.push({ id: pctx.projectId, settings, plan: { projectStart: settings.projectStart, calendar: settings.calendar, scheduleFrom: settings.scheduleFrom, projectFinish: settings.projectFinish, tasks, links }, raid: toRaid(issues), baseline, baselineName: pick?.name ?? null, external: externalLinks(issues, settings) });
    }
    return { projects: out };
  }

  // These read a plan's list, change it and write it back: one writer at a time per plan, so two people at once never drop an edit.
  for (const [list, names] of [['baselines', ['saveBaseline', 'deleteBaseline', 'approveBaseline']], ['scenarios', ['saveScenario', 'decideScenario', 'deleteScenario']], ['import-people', ['saveImportPeople']], ['settings', ['saveSettings']]])
    for (const name of names) { const fn = api[name]; api[name] = (ctx, payload) => org.alone(key(ctx, list), () => fn(ctx, payload)); }

  /** Resolver entry: errors meant for the user come back as { error, code }; others are logged. */
  async function handle(name, ctx, payload = {}) {
    try {
      // App managers count as Jira admins and as admins of every project. Each lookup runs at most once per call.
      const once = fn => { let p; return () => (p ??= fn()); }, manager = once(() => org.isAppManager(ctx)), projectAdmin = once(ctx.canAdmin), siteAdmin = once(ctx.isSiteAdmin);
      ctx = { ...ctx, projectAdmin, canAdmin: once(async () => (await projectAdmin()) || manager()), isSiteAdmin: once(async () => (await siteAdmin()) || manager()), ...(ctx.groups ? { groups: once(ctx.groups) } : {}) };
      if (Object.hasOwn(org.api, name)) return await org.api[name](ctx, payload);
      if (name === 'getProjectsData') return await getProjectsData(ctx, payload);
      if (name === 'enableProjectPlan') {
        const projectId = String(payload.projectId ?? '');
        if (!/^\d+$/.test(projectId) || !(await jira.canBrowseProject(projectId))) throw new UserError('Choose a Jira project you can open.');
        const manager = (await org.roles(ctx)).managePortfolio;
        const admin = !manager && await jira.canAdmin(projectId);
        if (!manager && !admin) throw new UserError('Ask a portfolio manager or Jira project administrator to enable this plan.');
        const project = { projectId, projectAdmin: () => admin };
        return await org.alone(key(project, 'settings'), async () => {
          const settings = await settingsOf(project);
          await writePage(project, true);
          await store.set(key(project, 'settings'), { ...settings, showPage: true });
          return { enabled: true };
        });
      }
      if (!Object.hasOwn(api, name)) throw new UserError('Unknown request.');
      needProject(ctx);
      return await api[name](ctx, payload);
    } catch (e) {
      // Forge turns this into the "Allow access" prompt for a user who has not given the app consent yet.
      if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
      if (e instanceof UserError) return { error: e.message, code: e.code };
      console.error(name, e);
      return { error: 'Something went wrong. Nothing was changed by the failed step; try again.' };
    }
  }
  return { ...api, handle, noteChange, syncDue, syncPlan, importFromHook, names: [...Object.keys(api), ...Object.keys(org.api), 'getProjectsData', 'enableProjectPlan'] };
}

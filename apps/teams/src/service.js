// Delivery Hub Teams backend logic. Storage and Jira are injected so the same code runs in Forge and in the local preview.
// Storage keys: 'settings', 'plan' (tasks and planning records), 'history' (finished work, for estimates), 'plan-rev:N' (short-lived save claims),
// 'releases' (Jira versions of the connected projects, read every 5 minutes), 'sync' (the last runs of scripts that copy other tools into Jira, read every 5 minutes; kept apart so it never races a plan save),
// 'logs:YYYY-MM' (demo timesheets only — in live mode time is logged as Jira work logs), 'plan-undo' (the plan before the last change),
// 'loads-failed' (the day the scheduled monthly load measurement was last tried, so a failing one retries once a day),
// 'refresh-failed' ({ at, error } of the last automatic refresh if it failed; {} once a refresh succeeds),
// 'refreshed-at' (when Jira was last read; plans saved before it have the plan's refreshedAt, so a refresh that changes nothing saves no new revision).
// Several teams: 'teams' lists them; the first team uses the keys above, team tN the same keys prefixed 'tN:'.
// 'managers' (app-wide): app managers, Jira users and groups with a Jira administrator's rights in every team.
import { createModel, normalize, emptyState, applyLogOp, leaveMode, absenceOf, absenceIssue, dateStatus, LEAVE_REASONS, UserError, DAY_MS, isoPlus } from './shared/model.js';
import { sampleSettings, sampleState, liveSettings, sampleReleases, sampleSync } from './shared/defaults.js';
import { validateSettings, validateManagers } from './shared/validate.js';
import { mapIssues, historyFromIssues, mergeTasks, issueFields, projectOf, splitFields, matchValues, ignored } from './shared/jira-map.js';
import { pastMonths, LOAD_MONTHS } from './shared/capacity.js';
import { period, defaultPeriod, validateSap, ruleJql, buildTimesheets, snapshotOf, changesSince } from './shared/timesheet.js';

const MEMBER_OPS = new Set(['start', 'log', 'deleteLog', 'releasePrivate', 'releaseLeave', 'requestLeave', 'cancelRequest', 'draft']);
const MEMBER_DRAFTS = new Set(['private', 'leave', 'pause', 'resume', 'estimate', 'finish', 'revise']);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const monthOf = iso => String(iso).slice(0, 7);
/** Every 'YYYY-MM' from the month of `from` to the month of `to`. */
const monthsBetween = (from, to) => { const out = []; for (let [y, m] = from.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= monthOf(to); m === 12 ? (y++, m = 1) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`); return out; };
const utcToday = () => new Date().toISOString().slice(0, 10);

/** The caller's local date when it is within a day of the server's UTC date (time zones), else the UTC date. */
export function pickDay(client, server) {
  return ISO.test(client ?? '') && Math.abs(Date.parse(client) - Date.parse(server)) <= DAY_MS ? client : server;
}

/** Monday–Sunday around a date. */
export function weekOf(iso) {
  const monday = isoPlus(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));
  return { from: monday, to: isoPlus(monday, 6) };
}

/** Plain text of a Jira rich-text (ADF) comment, and back. */
const adfText = node => (!node ? '' : typeof node === 'string' ? node : node.type === 'text' ? node.text ?? '' : (node.content ?? []).map(adfText).join(node.type === 'doc' ? '\n' : ''));
const adf = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
/** A Jira comment that mentions these accounts, then the text. */
const mentionDoc = (ids, text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [...ids.flatMap(id => [{ type: 'mention', attrs: { id } }, { type: 'text', text: ' ' }]), { type: 'text', text }] }] });

/** What a caller may not see of a task: its Jira title, key, assignee and blocker text. `prod` (noFriday factor ids) stays: the caller's plan must skip Fridays as the server's does. */
const hideTask = (t, name, prod) => ({ ...t, name, key: undefined, priority: undefined, created: undefined, troubleshooting: undefined, factors: (t.factors ?? []).filter(id => prod.has(id)), source: '', assignee: null, wait: t.wait ? { who: t.wait.who, reason: '', shared: false } : undefined });

// Forge storage holds at most 240 KB per key; the plan stays under it with room for the save's own fields.
const PLAN_LIMIT = 230 * 1024;
// Open issues a refresh takes. A planned task is ~370 bytes in the plan (~420 with a 120-character title), so 500 leave room for the
// changes, need-mapping list and other Jira work kept beside them; past that the save would be refused for its size, less clearly.
const OPEN_MAX = 500;
const tooManyOpen = () => new UserError('The project filters return more than ' + OPEN_MAX + ' open issues. Narrow the JQL in Delivery Hub Teams settings.');
/** Estimation history records kept (the newest); 1500 of up to ~150 bytes stay under the same limit. */
const HISTORY_MAX = 1500;
/** Start (ms) of the history window: estimation history, and past planning records, older than this are dropped. */
const historyCutoff = (settings, day) => Date.parse(day) - settings.general.historyMonths * 30.44 * DAY_MS;
const logChange = (plan, by, what) => { plan.changes = [{ at: new Date().toISOString(), by, what }, ...(plan.changes ?? [])].slice(0, 100); };

function createTeamService({ store, jira, today, forgetSap }) {
  // ---- demo timesheets (app storage) ----
  const readLogs = async months => (await Promise.all(months.map(m => store.get('logs:' + m)))).flatMap(list => list ?? []);
  /** Replace the given months (and any month the entries fall in) with these entries, and remember the months. */
  async function writeLogs(plan, logs, months = []) {
    const byMonth = Object.fromEntries(months.map(m => [m, []]));
    for (const e of logs) (byMonth[monthOf(e.date)] ??= []).push(e);
    await Promise.all(Object.entries(byMonth).map(([m, list]) => store.set('logs:' + m, list)));
    plan.logMonths = [...new Set([...(plan.logMonths ?? []), ...Object.keys(byMonth)])].sort();
  }

  /**
   * Persist the plan. Timesheet entries and estimation history have their own keys; history older than the window is dropped.
   * With a base revision, only one of two saves made from the same revision succeeds; the other must reload.
   */
  async function savePlan(next, settings, day, baseRev) {
    const { logs = [], completed = [], ...plan } = next;
    if (logs.length) await writeLogs(plan, logs);
    const cutoff = historyCutoff(settings, day), recent = completed.filter(c => Date.parse(c.at) >= cutoff);
    const history = recent.length > HISTORY_MAX ? [...recent].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, HISTORY_MAX) : recent;
    const size = new TextEncoder().encode(JSON.stringify(plan)).length;
    if (size > PLAN_LIMIT) throw new UserError('The plan is too large to save (' + Math.ceil(size / 1024) + ' KB of ' + PLAN_LIMIT / 1024 + ' KB). Narrow the projects\' JQL in Delivery Hub Teams settings.');
    if (baseRev !== undefined) {
      plan.rev = baseRev + 1;
      // The claim expires after a minute, so a slow save (a refresh, say) could take it after another save already stored this revision.
      if (!(await store.claim('plan-rev:' + plan.rev)) || ((await store.get('plan'))?.rev ?? 0) !== baseRev) throw new UserError('Someone else saved the plan at the same moment. Reload and try again.', 'stale');
    }
    await store.set('history', history);
    await store.set('plan', plan);
    return { ...plan, completed: history };
  }

  /** The settings and plan. `history`: false leaves the estimation history out (it is large), for callers that never show or save it. */
  async function load(day = today(), history = true) {
    const settings = (await store.get('settings')) ?? sampleSettings();
    let raw = await store.get('plan');
    // First use, or plans saved before timesheets and estimation history moved to their own keys.
    if (!raw || raw.logs?.length || raw.completed) raw = await savePlan(raw ?? (settings.demo ? sampleState(settings) : emptyState(settings)), settings, day);
    const { logs, completed, ...plan } = raw;
    return { settings, state: normalize({ ...plan, completed: completed ?? (history ? (await store.get('history')) ?? [] : []) }, settings) };
  }

  /** The plan under new settings. Queued tasks nobody can cover any more go back to "Needs mapping"; anything else unschedulable refuses the save. */
  function settle(state, settings, day) {
    const next = normalize(state, settings), model = createModel(settings, day);
    const orphan = t => !t.started && !t.history?.length && !model.eligible(t).length;
    next.unmapped = [...next.unmapped, ...next.tasks.filter(orphan).map(t => ({ key: t.key ?? '', summary: t.name, project: model.projects[t.p]?.name ?? '', reason: (model.projects[t.p]?.name ?? 'Its project') + ' has no lead or backup after the settings change.' }))];
    next.tasks = next.tasks.filter(t => !orphan(t));
    model.schedule(next);
    return next;
  }

  const settingsOf = async () => (await store.get('settings')) ?? sampleSettings();
  const refreshedAt = async state => (await store.get('refreshed-at')) ?? state.refreshedAt ?? null;
  /** Jira admins and app managers configure every team; a live team's team manager configures their own, so they need not ask an admin. */
  async function configure(ctx, settings) {
    if (!settings.demo && identify(settings, ctx.accountId)?.access === 'team') return;
    if (!(await ctx.isAdmin())) throw new UserError('Only Jira administrators, app managers and the team manager can change Delivery Hub Teams settings.');
  }

  /** Who is calling. In demo mode the caller picks a preview role; in live mode it comes from settings. */
  function identify(settings, accountId, demo) {
    if (settings.demo) {
      const access = ['member', 'team', 'pm'].includes(demo?.role) ? demo.role : 'team';
      const person = Number.isInteger(demo?.member) && settings.people[demo.member] ? demo.member : 0;
      return { access, person, pmProjects: settings.projects.map((_, i) => i), demo: true, name: 'Demo ' + { team: 'team manager', member: 'member', pm: 'project manager' }[access] };
    }
    const person = settings.people.findIndex(p => p.accountId === accountId && !p.archived);
    if (person < 0) return null;
    const p = settings.people[person];
    return { access: p.access, person, pmProjects: p.access === 'pm' ? p.pmProjects : [], demo: false, name: p.name };
  }

  // ---- timesheets: Jira work logs in live mode ----
  const liveTime = settings => !settings.demo && !!jira;

  /**
   * Work logged in Jira by team members in the range, on connected projects and the internal-work issue. `warning` is set when issues past `limit` were left out;
   * with `whole`, nothing is read then. With `me` (the caller), only what redact() keeps is searched: Jira refuses the whole search when the caller cannot browse
   * one of its projects or issues, so a project manager searches their own projects only, and a member their own work logs.
   */
  async function jiraWorklogs(settings, state, range, { limit = 500, me = null, whole = false } = {}) {
    const pm = me?.access === 'pm', internal = settings.general.internalIssue;
    const keys = settings.projects.filter((p, i) => p.jiraKey && !p.archived && (!pm || me.pmProjects.includes(i))).map(p => '"' + p.jiraKey + '"');
    // Time-off issues, by key: the first reason that uses each key names it.
    const absence = new Map();
    for (const r of ['', ...LEAVE_REASONS]) { const k = absenceIssue(settings.general, r); if (k && !absence.has(k)) absence.set(k, r); }
    const single = pm ? [] : [internal, ...absence.keys()].filter(Boolean).map(k => '"' + k + '"');
    if (!keys.length && !single.length) return { logs: [], warning: '' };
    const scope = [keys.length && 'project in (' + keys.join(',') + ')', single.length && 'key in (' + single.join(',') + ')'].filter(Boolean).join(' OR ');
    // Search results carry up to 20 work logs per issue; only issues with more need their own request.
    const issues = await searchAll('(' + scope + ') AND worklogDate >= "' + range.from + '" AND worklogDate <= "' + range.to + '"' + (me?.access === 'member' ? ' AND worklogAuthor = currentUser()' : ''), ['project', 'issuetype', 'summary', 'components', 'worklog', ...splitFields(settings)], limit + 1);
    const warning = issues.length > limit ? 'More than ' + limit + ' issues have time logged from ' + range.from + ' to ' + range.to + '; only the first ' + limit + ' are counted. Choose a shorter period.' : '';
    if (warning && whole) return { logs: [], warning };
    issues.length = Math.min(issues.length, limit);
    const person = new Map(settings.people.map((p, i) => [p.accountId, i]));
    const tasks = new Map(state.tasks.map(t => [t.id, t])), after = Date.parse(range.from) - DAY_MS, before = Date.parse(range.to) + 2 * DAY_MS, out = [];
    // shortcut: one request per issue with time in the range, 8 at a time; fine for one team, use /worklog/updated for large sites.
    for (let i = 0; i < issues.length; i += 8) await Promise.all(issues.slice(i, i + 8).map(async issue => {
      const isInternal = issue.key === internal, off = absence.has(issue.key) && !isInternal ? absence.get(issue.key) : null;
      const inline = issue.fields?.worklog, all = inline?.worklogs && inline.total <= inline.worklogs.length ? inline.worklogs : await jira.worklogs(issue.id, after, before);
      for (const w of all) {
        const who = person.get(w.author?.accountId), date = String(w.started).slice(0, 10);
        if (who === undefined || date < range.from || date > range.to) continue;
        out.push({
          id: String(w.id), issue: String(issue.id), who, date, minutes: Math.round(w.timeSpentSeconds / 60), note: adfText(w.comment).trim(),
          task: !isInternal && off == null && tasks.has('jira-' + issue.id) ? 'jira-' + issue.id : null,
          p: isInternal || off != null ? null : tasks.get('jira-' + issue.id)?.p ?? projectOf(settings, issue.fields) ?? null,
          label: isInternal ? 'Internal work' : off != null ? 'Time off' + (off ? ' · ' + off : '') : issue.key + ' · ' + (issue.fields?.summary ?? ''),
          ...(off != null ? { absence: off } : {})
        });
      }
    }));
    return { logs: out, warning };
  }

  /** Add, change or delete a Jira work log as the caller. Returns { date } the entry is now on, and a `warning` when a moved entry's old work log stayed. */
  async function writeWorklog(settings, state, op) {
    if (op.kind === 'deleteLog') {
      if (!/^\d+$/.test(String(op.issue)) || !/^\d+$/.test(String(op.id))) throw new UserError('This time entry is not valid. Reload and try again.');
      await jira.deleteWorklog(String(op.issue), String(op.id));
      return { date: op.date };
    }
    const e = op.entry ?? {}, minutes = Number(e.minutes), date = String(e.date ?? ''), note = String(e.note ?? '').trim().slice(0, 400);
    if (!ISO.test(date)) throw new UserError('Choose a date.');
    if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 1440) throw new UserError('Enter a duration of up to 24 hours.');
    const issueOf = task => (absenceOf(task) != null ? absenceIssue(settings.general, absenceOf(task)) : task ? state.tasks.find(t => t.id === task && t.key)?.key : settings.general.internalIssue);
    const absence = absenceOf(e.task), issue = issueOf(e.task);
    if (!issue) throw new UserError(absence != null ? 'Ask an admin to set the Jira issues for time off in Delivery Hub Teams settings.' : e.task ? 'Time can only be logged on Jira issues.' : 'Ask an admin to set an internal-work issue in Delivery Hub Teams settings.');
    // Noon UTC keeps the work log on the chosen day in every time zone a team is likely to be in.
    const body = { timeSpentSeconds: minutes * 60, started: date + 'T12:00:00.000+0000', ...(note ? { comment: adf(note) } : {}) };
    const sameIssue = String(e.task ?? '') === String(e.prevTask ?? '');
    // shortcut: Jira has no idempotency key, so a retried request can add a work log twice; the entry is visible and editable.
    if (e.id && e.issue && sameIssue) await jira.updateWorklog(String(e.issue), String(e.id), body);
    else {
      await jira.addWorklog(issue, body);
      // Moved to another issue. The new work log is in: a failed delete must not fail the save, or every retry adds another.
      if (e.id && e.issue) try { await jira.deleteWorklog(String(e.issue), String(e.id)); } catch (err) {
        console.error('deleteWorklog', e.issue, err);
        return { date, warning: 'Logged on ' + issue + '; the old entry on ' + (issueOf(e.prevTask) || e.issue) + ' could not be removed. Delete it in Jira.' };
      }
    }
    return { date };
  }

  /** Timesheet entries in a date range: Jira work logs in live mode, app storage in the demo. Returns { logs, warning }. */
  async function timesheets(settings, state, range, opts) {
    if (liveTime(settings)) return jiraWorklogs(settings, state, range, opts);
    const months = monthsBetween(range.from, range.to);
    return { logs: (await readLogs(months.filter(m => state.logMonths.includes(m)))).filter(e => e.date >= range.from && e.date <= range.to), warning: '' };
  }

  /**
   * Remove what the caller's role must not see. Demo data is fictional and returned whole so roles can be previewed.
   * Issues were read from Jira with the team manager's access, so other roles only get titles they are entitled to.
   */
  async function redact(state, me, model) {
    if (me.demo) return state;
    const s = structuredClone(state), prod = new Set((model.settings.factors ?? []).filter(f => f.noFriday).map(f => f.id));
    s.ops = [];
    s.privateTime = s.privateTime.map(b => (me.access === 'member' && b.who === me.person ? b : { ...b, name: 'Private time' }));
    if (me.access === 'team') s.logs = s.logs.map(e => ({ ...e, note: '' }));
    // Everyone's plan needs the reserved hours; which Jira work is behind them stays with the team manager and the person.
    if (me.access !== 'team') s.reserve = model.reserve(state).map(r => (me.access === 'member' && r.who === me.person ? r : { who: r.who, week: r.week, hours: r.hours }));
    if (me.access !== 'team') { s.changes = []; s.external = []; s.externalError = undefined; s.loadHistory = null; } // other Jira work is the team manager's view
    // Why someone is away (sick leave, say) is for the team manager and the person only.
    s.leave = s.leave.map(l => (me.access === 'team' || l.who === me.person ? l : { ...l, reason: '' }));
    if (me.access !== 'team') s.leaveRequests = me.access === 'member' ? s.leaveRequests.filter(r => r.who === me.person) : [];
    if (me.access === 'member') {
      const plan = model.schedule(state);
      const mine = t => plan.get(t.id)?.who === me.person || t.wait?.who === me.person || t.history?.some(h => h.who === me.person);
      s.tasks = s.tasks.map(t => (mine(t) ? t : hideTask(t, 'Team work', prod)));
      s.logs = s.logs.filter(e => e.who === me.person);
      s.completed = [];
      s.unmapped = [];
    }
    if (me.access === 'pm') {
      const mine = new Set(me.pmProjects);
      const ids = s.tasks.filter(t => mine.has(t.p) && t.key).map(t => t.id.slice('jira-'.length));
      const allowed = jira && ids.length ? await jira.canBrowse(ids) : null;
      s.tasks = s.tasks.map(t => {
        if (!mine.has(t.p)) return hideTask(t, 'Other team work', prod);
        if (allowed && t.key && !allowed.has(t.id.slice('jira-'.length))) return hideTask(t, 'Restricted issue', prod);
        return t.wait && !t.wait.shared ? { ...t, wait: { ...t.wait, reason: 'Waiting' } } : t;
      });
      s.logs = s.logs.filter(e => mine.has(e.p)).map(e => ({ ...e, note: '', who: -1, label: '' }));
      s.notes = Object.fromEntries(Object.entries(s.notes).filter(([p]) => mine.has(Number(p))));
      s.completed = [];
      s.unmapped = [];
    }
    return s;
  }

  /** A date range of at most 62 days (two months), defaulting to the week of `day`. */
  function rangeFor(range, day) {
    if (!range) return weekOf(day);
    const { from, to } = range;
    if (!ISO.test(from) || !ISO.test(to) || to < from || Date.parse(to) - Date.parse(from) > 61 * DAY_MS) throw new UserError('Choose a valid period.');
    return { from, to };
  }

  /** Workspace with the timesheet entries of the requested period. */
  async function workspace(ctx, demo, range) {
    const { settings, state } = await load(ctx.today, false);
    const me = identify(settings, ctx.accountId, demo);
    if (!me) return { notMember: true, isAdmin: await ctx.isAdmin() };
    if (me.demo || me.access === 'team') state.completed = (await store.get('history')) ?? []; // redact() empties it for everyone else
    state.refreshedAt = await refreshedAt(state);
    const period = rangeFor(range, ctx.today);
    // Jira refuses the whole work log search when one project or issue in it is gone or hidden; the plan must still open.
    const { logs, warning } = await timesheets(settings, state, period, { me }).catch(e => (console.error('timesheets', e), { logs: [], warning: 'Time logged in Jira could not be read. A connected project, the internal work issue or a time off issue may no longer exist, or you cannot see it. Check them in Delivery Hub Teams settings.' }));
    state.logs = logs;
    const undo = me.access === 'team' ? await store.get('plan-undo') : null, sync = !settings.sources?.length ? [] : settings.demo ? sampleSync() : me.access === 'team' ? (await store.get('sync')) ?? [] : []; // the demo lets anyone preview the manager's view
    const releases = settings.demo ? sampleReleases(settings, ctx.today) : (await store.get('releases')) ?? [];
    const refreshFailed = !settings.demo && me.access === 'team' ? (await store.get('refresh-failed'))?.error ?? null : null;
    return { settings, state: await redact(state, me, createModel(settings, ctx.today)), me, today: ctx.today, range: period, timeInJira: liveTime(settings), undo: undo?.rev === state.rev ? undo.what : null, logsWarning: warning, sync, releases, refreshFailed };
  }

  function authorize(me, op, model, state, settings) {
    if (me.demo || me.access === 'team') return;
    if (me.access === 'pm') {
      if (op.kind === 'note' && me.pmProjects.includes(Number(op.p))) return;
      if (op.kind === 'draft' && op.v?.kind === 'queued' && me.pmProjects.includes(Number(op.v.p))) return;
      throw new UserError('Project managers can add tasks and notes on their own projects only.');
    }
    if (!MEMBER_OPS.has(op.kind) || (op.kind === 'draft' && !MEMBER_DRAFTS.has(op.v?.kind))) throw new UserError('Ask the team manager to make this change.');
    if (op.kind === 'draft' && op.v.kind === 'private') {
      const block = op.v.blockId && state.privateTime.find(b => b.id === op.v.blockId);
      if (Number(op.v.who) !== me.person || (block && block.who !== me.person)) throw new UserError('You can only protect your own time.');
      return;
    }
    if (op.kind === 'requestLeave') {
      if (leaveMode(settings.general) !== 'request') throw new UserError('Ask the team manager to make this change.');
      if (Number(op.v?.who) !== me.person) throw new UserError('You can only change your own time off.');
      return;
    }
    if (op.kind === 'cancelRequest') {
      if (state.leaveRequests.find(r => r.id === op.id)?.who !== me.person) throw new UserError('You can only cancel your own requests.');
      return;
    }
    if (op.kind === 'releaseLeave' || (op.kind === 'draft' && op.v.kind === 'leave')) {
      if (leaveMode(settings.general) !== 'free') throw new UserError('Ask the team manager to make this change.');
      if (Number(op.kind === 'draft' ? op.v.who : op.who) !== me.person) throw new UserError('You can only change your own time off.');
      return;
    }
    if (op.kind === 'releasePrivate') {
      if (state.privateTime.find(b => b.id === op.id)?.who !== me.person) throw new UserError('You can only release your own time.');
      return;
    }
    if (op.kind === 'log' || op.kind === 'deleteLog') return; // entries are always the caller's own (Jira enforces it in live mode)
    const taskId = op.kind === 'start' ? op.taskId : op.v.taskId;
    if (model.schedule(state).get(taskId)?.who !== me.person) throw new UserError('You can only update your own assignments.');
  }

  /** What Delivery Hub Teams reads from Jira: connected projects, their filters, other projects and the time issues. Only Jira admins change it. */
  const jiraScope = s => JSON.stringify([s.projects.map((p, i) => [i, p.jiraKey || '', p.jql || '', !!p.archived]).filter(([, k, q]) => k || q), s.general.loadProjects || '', s.general.internalIssue || '', s.general.absenceIssues ?? {}, (s.sources ?? []).map(x => x.issue)]);
  const activeProjects = settings => settings.projects.map((p, i) => ({ ...p, i })).filter(p => p.jiraKey && !p.archived);

  /** Read open issues of all connected projects and merge them into the plan. Saves nothing unless every page succeeded. */
  async function doRefresh(settings, state, day, active, by) {
    const fields = issueFields(settings);
    // One search for every project on the default filter; projects with their own JQL need their own search.
    const plain = active.filter(p => !p.jql), custom = active.filter(p => p.jql), open = [];
    if (plain.length) for (const issue of await searchAll('project in (' + plain.map(p => '"' + p.jiraKey + '"').join(',') + ') AND statusCategory != Done ORDER BY Rank ASC', fields)) open.push({ p: projectOf(settings, issue.fields), issue });
    for (const p of custom) for (const issue of await searchAll(p.jql, fields)) open.push({ p: p.i, issue });
    const seen = new Set(), unique = open.filter(({ p, issue }) => p !== undefined && !seen.has(issue.id) && seen.add(issue.id));
    if (unique.length > OPEN_MAX) throw tooManyOpen(); // each search stops at the limit; projects with their own JQL add up
    // An issue of a shared Jira project whose components or field values match no planning project, and no planning project takes the rest.
    const orphan = ({ issue: { key, fields: f = {} } }) => {
      const used = [...new Set(settings.projects.filter(p => p.jiraKey === f.project?.key).map(p => p.splitField || ''))], values = [...new Set(used.flatMap(id => matchValues(f, id)))];
      return { key, summary: String(f.summary || '').slice(0, 120), project: f.project?.key ?? '', reason: 'No planning project takes its ' + (f.issuetype?.name ?? 'issue') + ' with values ' + (values.join(', ') || 'none') + '.' };
    };
    const orphans = open.filter(x => x.p === undefined && !seen.has(x.issue.id) && !ignored(settings, x.issue.fields?.issuetype?.name)).map(orphan);
    const mapped = mapIssues(unique, settings, state.completed, day), tasks = mapped.tasks, unmapped = [...orphans, ...mapped.unmapped];
    // Other projects' work is only counted as load: a key Jira refuses must not stop planning the connected ones, nor erase what the last read found.
    const other = await readOther(settings).then(o => ({ ...o, externalError: undefined }), e => (console.error('readOther', e), {
      external: state.external, externalNoEstimate: state.externalNoEstimate ?? 0,
      externalError: 'Other Jira projects (' + settings.general.loadProjects + ') could not be read; their work is from the last successful read. Check the keys in Delivery Hub Teams settings.'
    }));
    // The plan only grows otherwise: time off that ended before the history window goes, and so do tasks added here that finished before it.
    // Private time is read from today on, and from a kept started task's start (its work pauses over it), so it goes once it ended before both, or before the window.
    const model = createModel(settings, day), cut = model.cal.dayIndex(new Date(historyCutoff(settings, day)).toISOString()) * model.spd, before = model.schedule(state);
    const keptTasks = state.tasks.filter(t => t.id.startsWith('jira-') || t.actual == null || !(before.get(t.id)?.end <= cut)), privateFrom = Math.max(cut, Math.min(model.now, ...keptTasks.filter(t => t.started).map(t => t.started.start)));
    const kept = { privateTime: state.privateTime.filter(b => b.start + b.len > privateFrom), leave: state.leave.filter(l => l.start + l.len > cut), tasks: keptTasks };
    const next = mergeTasks({ ...state, ...kept, ...other, unmapped: unmapped.slice(0, 200), unmappedTotal: unmapped.length }, tasks);
    model.schedule(next);
    // Nothing new: no save, so the revision stays and Undo and open previews keep working. Only the time of the read is kept.
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      if (by !== 'Automatic refresh') logChange(next, by, 'Refreshed from Jira: ' + tasks.length + ' issues planned, ' + unmapped.length + ' need mapping');
      await savePlan(next, settings, day, state.rev);
    }
    await store.set('refreshed-at', new Date().toISOString());
    if ((await store.get('refresh-failed'))?.at) await store.set('refresh-failed', {});
  }

  /**
   * Last run of each sync script: the script writes the issue property `relay.sync` ({ at, created, updated, closed, conflicts, errors, note })
   * on its sync issue at the end of every run (scripts/sync.mjs). Read every 5 minutes, so a script that stopped shows as late.
   */
  async function readSync(settings) {
    const sources = (settings.sources ?? []).filter(x => x.issue);
    if (!sources.length || !jira) return;
    // One search per issue: Jira refuses a search naming a deleted issue, which would hide every tool's last run.
    const found = await Promise.all(sources.map(x => jira.search({ jql: 'key = "' + x.issue + '"', fields: ['summary'], properties: ['relay.sync'], maxResults: 1 }).then(r => r.issues?.[0], () => null)));
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
    await store.set('sync', sources.map((x, i) => {
      const r = found[i]?.properties?.['relay.sync'] ?? null;
      if (!found[i]) return { name: x.name, issue: x.issue, every: x.every, problem: 'Delivery Hub Teams cannot see ' + x.issue + '.' };
      if (!r || Number.isNaN(Date.parse(r.at))) return { name: x.name, issue: x.issue, every: x.every, problem: 'No run recorded yet.' };
      return { name: x.name, issue: x.issue, every: x.every, at: new Date(r.at).toISOString(), created: num(r.created), updated: num(r.updated), closed: num(r.closed), conflicts: num(r.conflicts), errors: num(r.errors), note: String(r.note ?? '').slice(0, 200) };
    }));
  }

  /** Jira versions (releases) of the connected projects, for the Releases page. A version's description may hold a link, e.g. to the build in JFrog. */
  async function readReleases(settings) {
    if (!jira) return;
    const out = [];
    for (const key of [...new Set(activeProjects(settings).map(p => p.jiraKey))].slice(0, 30))
      for (const v of await jira.versions(key))
        if (!v.archived) out.push({ id: String(v.id), key, p: settings.projects.findIndex(p => p.jiraKey === key && !p.archived), name: String(v.name ?? '').slice(0, 100), date: String(v.releaseDate ?? '').slice(0, 10), released: !!v.released, url: String(v.description ?? '').match(/https:\/\/\S+/)?.[0]?.slice(0, 500) ?? '' });
    await store.set('releases', out);
  }

  /** Keys of the other Jira projects whose work counts as load; a connected project is planned, so it is left out here. */
  const otherKeys = settings => {
    const connected = new Set(activeProjects(settings).map(p => p.jiraKey));
    return String(settings.general.loadProjects ?? '').split(',').map(k => k.trim()).filter(k => k && !connected.has(k));
  };
  /** Open issues of the other Jira projects assigned to team members: load Delivery Hub Teams counts but does not plan. */
  async function readOther(settings) {
    const keys = otherKeys(settings), person = new Map(settings.people.filter(p => p.accountId && !p.archived).map(p => [p.accountId, settings.people.indexOf(p)]));
    if (!keys.length || !person.size) return { external: [], externalNoEstimate: 0 };
    // shortcut: the 1000 issues due first; a team with more open work elsewhere sees a partial picture.
    const issues = await searchAll('project in (' + keys.map(k => '"' + k + '"').join(',') + ') AND statusCategory != Done AND assignee in (' + [...person.keys()].map(id => '"' + id + '"').join(',') + ') ORDER BY duedate ASC', ['summary', 'project', 'assignee', 'timeestimate', 'timeoriginalestimate', 'duedate'], 1000);
    const external = [];
    let externalNoEstimate = 0;
    for (const { key, fields: f = {} } of issues) {
      const who = person.get(f.assignee?.accountId), sec = f.timeestimate ?? f.timeoriginalestimate;
      if (who === undefined || f.timeestimate === 0) continue; // nothing left to do
      if (!(sec > 0)) { externalNoEstimate++; continue; }
      external.push({ key, summary: String(f.summary ?? '').slice(0, 80), project: f.project?.key ?? '', who, hours: Math.round(sec / 360) / 10, to: /^\d{4}-\d{2}-\d{2}$/.test(f.duedate ?? '') ? f.duedate : '' });
    }
    return { external: external.slice(0, 500), externalNoEstimate };
  }

  /** Hours logged on each planning project over the last complete months, for projects whose monthly load is measured. */
  async function measureLoads(settings, state, day) {
    const range = pastMonths(day), hours = {}, { logs, warning } = await timesheets(settings, state, range, { limit: 2000, whole: true });
    // A partial count would save averages that are too low.
    if (warning) throw new UserError('Monthly loads were not measured: more than 2000 issues have time logged from ' + range.from + ' to ' + range.to + '.');
    for (const e of logs) if (e.p != null && e.absence == null) hours[e.p] = (hours[e.p] ?? 0) + e.minutes / 60;
    return { ...range, months: LOAD_MONTHS, hours: Object.fromEntries(Object.entries(hours).map(([p, h]) => [p, Math.round(h * 10) / 10])), at: new Date().toISOString() };
  }
  async function saveLoads(settings, state, day, by) {
    const next = { ...state, loadHistory: await measureLoads(settings, state, day) };
    logChange(next, by, 'Measured monthly loads from hours logged ' + next.loadHistory.from + ' to ' + next.loadHistory.to);
    await savePlan(next, settings, day, state.rev);
  }
  /** Whether a project's monthly load is measured and the last complete month is not in it yet. */
  const loadsStale = (settings, state, day) => settings.projects.some(p => p.load === 'auto' && !p.archived) && state.loadHistory?.to !== pastMonths(day).to;

  const api = {
    getWorkspace: (ctx, { demo, range }) => workspace(ctx, demo, range),

    async apply(ctx, { op, demo, opId, range }) {
      const { settings, state } = await load(ctx.today);
      const me = identify(settings, ctx.accountId, demo);
      if (!me) throw new UserError('You are not on the planning team.');
      if (!op || typeof op.kind !== 'string') throw new UserError('Unknown change.');
      // Kept in the size-limited plan for the next 50 changes, so only short ids are accepted.
      if (opId != null && !/^[\w-]{1,64}$/.test(opId)) throw new UserError('Unknown change.');
      const model = createModel(settings, ctx.today);
      authorize(me, op, model, state, settings);

      if (op.kind === 'log' || op.kind === 'deleteLog') {
        // The period the caller is looking at, while the entry is in it; else the entry's week.
        const around = date => (range && date >= range.from && date <= range.to ? range : weekOf(date));
        if (liveTime(settings)) { const { date, warning } = await writeWorklog(settings, state, op); return { ...(await workspace(ctx, demo, around(date))), ...(warning ? { warning } : {}) }; }
        // Demo: entries live in month keys and never rewrite the plan. New entries carry a client-made id, so a retry overwrites.
        const e = op.entry ?? {};
        const months = [...new Set([op.kind === 'log' ? e.date : op.date, e.prevDate].filter(Boolean).map(monthOf))];
        if (!months.length || !months.every(m => /^\d{4}-\d{2}$/.test(m))) throw new UserError('Choose a date.');
        const known = state.logMonths.length;
        await writeLogs(state, applyLogOp(await readLogs(months), op, me, state.tasks), months);
        if (state.logMonths.length !== known) await savePlan(state, settings, ctx.today, state.rev);
        return workspace(ctx, demo, around(op.kind === 'log' ? e.date : op.date));
      }

      if (opId && state.ops.includes(opId)) return workspace(ctx, demo, range); // retried request: already applied
      let next, summary, fresh;
      if (op.kind === 'reset') {
        if (!settings.demo) throw new UserError('Only the demo plan can be reset.');
        await writeLogs(state, [], state.logMonths);
        // Jira admins (who may change the demo's settings) get the current demo settings back too, so new features show.
        fresh = (await ctx.isAdmin()) ? sampleSettings() : null;
        next = { ...sampleState(fresh ?? settings), logMonths: state.logMonths };
        logChange(next, me.name, fresh ? 'Reset the demo plan and settings' : 'Reset the demo plan');
      } else {
        // Previews are calculated against a revision; refuse to apply one that is out of date.
        if ((op.kind === 'draft' || op.kind === 'scenario' || (op.kind === 'start' && op.baseRev != null)) && op.baseRev !== state.rev) throw new UserError('Someone else changed the plan. Review the change again.', 'stale');
        ({ next, summary } = model.applyOp(state, op, me));
        logChange(next, me.name, summary);
      }
      next.ops = [...state.ops, opId].filter(Boolean).slice(-50);
      await savePlan(next, settings, ctx.today, state.rev);
      if (fresh) await store.set('settings', fresh); // after the plan, as in saveSettings: a lost save race keeps both as they were
      if (op.kind === 'reset') return workspace(ctx, demo, range);
      // Written after the save, so it always belongs to the revision that was saved.
      const { changes, ops, logs, completed, ...before } = state;
      await store.set('plan-undo', { rev: state.rev + 1, what: summary, plan: before }).catch(e => console.error('plan-undo', e));
      const warning = await jiraFollowUp(settings, state, next, op, model);
      return { ...(await workspace(ctx, demo, range)), ...(warning ? { warning } : {}) };
    },

    /** Team manager: put the plan back as it was before the last change. Anything already written to Jira stays. */
    async undo(ctx, { demo, range }) {
      const { settings, state } = await load(ctx.today);
      const me = identify(settings, ctx.accountId, demo);
      if (me?.access !== 'team') throw new UserError('Only the team manager can undo changes.');
      const u = await store.get('plan-undo');
      if (u?.rev !== state.rev) throw new UserError('Only the most recent change can be undone, and the plan has changed since. Reload to see it.', 'stale');
      // History stays; only the record of a finish this undo takes back goes.
      const reopened = new Set(u.plan.tasks.filter(t => t.actual == null).map(t => t.id));
      const next = { ...u.plan, completed: state.completed.filter(c => c.source !== 'relay' || !reopened.has(c.id)), changes: state.changes, ops: state.ops, logMonths: state.logMonths, refreshedAt: state.refreshedAt };
      createModel(settings, ctx.today).schedule(normalize(next, settings));
      logChange(next, me.name, 'Undid: ' + u.what);
      await savePlan(next, settings, ctx.today, state.rev);
      return workspace(ctx, demo, range);
    },

    /** Issue panel in Jira: how this issue is planned. Anyone who can open the issue sees it; private details stay out. */
    async issuePlan(ctx) {
      const { settings, state } = await load(ctx.today, false);
      const t = !settings.demo && state.tasks.find(t => t.id === 'jira-' + ctx.issueId);
      if (!t) return { planned: false };
      const M = createModel(settings, ctx.today), plan = M.schedule(state), x = plan.get(t.id), p = M.projects[t.p], likely = { end: Math.min(M.likelySchedule(state).get(t.id).end, x.end) }; // the no-buffer run can place a task later
      const ds = dateStatus(t), iso = d => (d ? M.fmtIso(d) : '');
      // The person planned for it, or the team manager, can answer the asked date right here (answerDate checks it again).
      const me = identify(settings, ctx.accountId), mine = me?.access === 'team' || (me?.access === 'member' && x.who === me.person);
      const answer = mine && liveTime(settings) && t.key && t.actual == null && settings.general.teamDateField
        ? { taskId: t.id, asked: t.asked ?? '', ...(t.asked && x.end > (M.cal.dayIndex(t.asked) + 1) * M.spd ? { atRisk: true } : {}),
          suggest: Number.isFinite(x.end) ? M.cal.isoOfDay(Math.floor((x.end - 1) / M.spd)) : t.asked ?? ctx.today } : null;
      return {
        answer,
        src: t.src ?? '', likely: M.fmt(likely.end - 1), latest: M.fmt(x.end - 1), asked: iso(t.asked), promised: iso(t.promised), dateStatus: ds, missesFinal: M.missesFinal(t, x),
        planned: true, status: M.statusOf(t), owner: M.who(x.who).name, window: M.span(x.start, x.end - 1),
        work: M.hrs(M.effectiveWork(t)), buffer: M.hrs(M.duration(t) - M.effectiveWork(t)), waiting: t.wait ? (t.wait.shared ? t.wait.reason : 'Waiting') : '',
        project: p?.name ?? '', projectForecast: M.fmt(M.finish(state, plan, t.p)), due: p ? M.dueText(p) : ''
      };
    },

    async projectPlanLink(ctx, { taskId }) {
      const { settings, state } = await load(ctx.today, false);
      const me = identify(settings, ctx.accountId), task = state.tasks.find(t => t.id === taskId);
      if (!jira || !task?.key || !me || (me.access !== 'team' && !(me.access === 'pm' && me.pmProjects.includes(task.p)))) {
        throw new UserError('Open a Jira issue in one of your projects to review its plan.');
      }
      const issueId = task.id.slice('jira-'.length);
      if (!/^\d+$/.test(issueId) || !(await jira.canBrowse([issueId])).has(issueId)) throw new UserError('Jira does not let you open this issue.');
      const projectKey = task.key.split('-')[0];
      const page = await jira.projectPlanPage(projectKey).catch(() => null);
      const match = /^\/jira\/[a-z-]+\/projects\/([A-Z][A-Z0-9_]*)\/apps\/[\w-]+\/[\w-]+\/?$/.exec(page?.path);
      return { path: page?.enabled && match?.[1] === projectKey
        ? page.path + '?task=' + encodeURIComponent(task.key) : '/browse/' + encodeURIComponent(task.key) };
    },

    /** Team manager: set the Jira assignee to the planned owner. (The Jira due date is the project manager's: see answerDate.) */
    async pushToJira(ctx, { taskId, field, range }) {
      const { settings, state } = await load(ctx.today);
      const me = identify(settings, ctx.accountId);
      if (settings.demo || !jira) throw new UserError('Writing to Jira works in live mode inside Jira.');
      if (me?.access !== 'team') throw new UserError('Only the team manager can update Jira.');
      const model = createModel(settings, ctx.today), x = model.schedule(state).get(taskId);
      const next = structuredClone(state), t = next.tasks.find(t => t.id === taskId && t.key);
      if (!t || !x) throw new UserError('This task is not a Jira issue.');
      if (field === 'assignee') {
        const person = settings.people[x.who];
        if (!person?.accountId) throw new UserError('Link ' + (person?.name ?? 'this person') + ' to a Jira user in Delivery Hub Teams settings first.');
        await jira.updateIssue(t.key, { assignee: { accountId: person.accountId } });
        t.assignee = { id: person.accountId, name: person.name };
        logChange(next, me.name, t.key + ': Jira assignee set to ' + person.name);
      } else throw new UserError('Unknown Jira update.');
      await savePlan(next, settings, ctx.today, state.rev);
      return workspace(ctx, undefined, range);
    },

    /**
     * The person planned for a task, or the team manager, answers the date the project manager asked for (the Jira due date):
     * the same date confirms it, another date proposes it. Live: written to the Jira Team date field, with a comment that mentions
     * the project's managers, so the conversation stays on the issue. Demo: kept in the plan only.
     */
    async answerDate(ctx, { taskId, date, note, demo, range }) {
      const { settings, state } = await load(ctx.today), me = identify(settings, ctx.accountId, demo);
      const model = createModel(settings, ctx.today), x = model.schedule(state).get(taskId), next = structuredClone(state), t = next.tasks.find(t => t.id === taskId);
      if (!t || !x || t.actual != null) throw new UserError('This task is no longer open in the plan.');
      if (me?.access !== 'team' && !(me?.access === 'member' && x.who === me.person)) throw new UserError('Only the person planned for this task, or the team manager, can answer its date.');
      if (!ISO.test(String(date)) || Number.isNaN(Date.parse(date))) throw new UserError('Choose a date.');
      const why = String(note ?? '').trim().slice(0, 300), confirm = date === t.asked;
      const text = me.name + (confirm ? ' confirms ' + model.fmtIso(date) : ' proposes ' + model.fmtIso(date) + (t.asked ? ' instead of ' + model.fmtIso(t.asked) : '')) + (why ? ': ' + why : '') + '.';
      let warning = '';
      if (liveTime(settings)) {
        const field = settings.general.teamDateField;
        if (!t.key) throw new UserError('Dates are agreed on Jira issues only.');
        if (!field) throw new UserError('Ask a Jira administrator to choose the Team date field in Delivery Hub Teams settings first.');
        await jira.updateIssue(t.key, { [field]: date });
        const ids = settings.people.filter(p => p.access === 'pm' && !p.archived && p.accountId && p.pmProjects.includes(t.p)).map(p => p.accountId);
        try { await jira.addComment(t.key, mentionDoc(ids, 'Team date: ' + text)); } catch (e) { console.error('comment', t.key, e); warning = 'The Team date is saved in Jira, but the comment could not be added.'; }
      }
      t.promised = date;
      logChange(next, me.name, (t.key ? t.key + ' · ' : '') + t.name + ' · ' + text);
      await savePlan(next, settings, ctx.today, state.rev);
      return { ...(await workspace(ctx, demo, range)), ...(warning ? { warning } : {}) };
    },

    async getSettings(ctx) {
      const { settings, state } = await load(ctx.today);
      await configure(ctx, settings);
      return { settings, sync: settings.demo ? sampleSync() : (await store.get('sync')) ?? [], admin: await ctx.isAdmin(), jiraAdmin: await ctx.isJiraAdmin(), completed: state.completed, unmapped: state.unmapped, unmappedTotal: state.unmappedTotal ?? state.unmapped.length, refreshedAt: await refreshedAt(state), today: ctx.today, jira: !!jira };
    },

    async saveSettings(ctx, { settings: input, switchMode }) {
      const { settings: prev, state } = await load(ctx.today);
      await configure(ctx, prev);
      if (switchMode) {
        if (!(await ctx.isAdmin())) throw new UserError('Only Jira administrators and app managers can switch between demo and live data.');
        const settings = prev.demo ? liveSettings(prev) : sampleSettings();
        // Going live starts with the admin who switched as team manager, so they can open the planner straight away.
        if (prev.demo && jira) settings.people = [{ name: (await jira.myself()).displayName, role: '', access: 'team', skills: settings.systems.map((_, i) => i), accountId: ctx.accountId, pmProjects: [], archived: false, days: [0, 1, 2, 3, 4], hoursPerDay: settings.general.workdayHours }];
        await writeLogs(state, [], state.logMonths);
        const next = { ...(settings.demo ? sampleState(settings) : emptyState(settings)), logMonths: state.logMonths };
        logChange(next, 'Admin', settings.demo ? 'Switched to demo data' : 'Switched to live Jira data');
        // The plan first: when another save wins, the settings stay as they were too.
        await savePlan(next, settings, ctx.today, state.rev);
        await store.set('settings', settings);
        await store.set('plan-undo', {});
        return api.getSettings(ctx);
      }
      const settings = validateSettings({ ...input, demo: prev.demo }, prev);
      if (identify(settings, ctx.accountId)?.access !== 'team' && !(await ctx.isAdmin())) throw new UserError('Keep yourself as team manager, or ask a Jira administrator or app manager to make this change.');
      // The background refresh searches as the app, which may see more than the team manager or an app manager does.
      if (jiraScope(settings) !== jiraScope(prev) && !(await ctx.isJiraAdmin())) throw new UserError('Only Jira administrators can change which Jira projects, filters and issues Delivery Hub Teams reads.');
      const next = settle(state, settings, ctx.today);
      logChange(next, 'Admin', 'Settings saved');
      // The plan first: when another save wins, the settings stay as they were too.
      await savePlan(next, settings, ctx.today, state.rev);
      await store.set('settings', settings);
      return api.getSettings(ctx);
    },

    /** Admin: someone left. Remove their name, Jira link, private time and absences; their work records stay anonymous. */
    async forgetPerson(ctx, { index }) {
      const { settings, state } = await load(ctx.today), i = Number(index);
      await configure(ctx, settings);
      if (!settings.people[i]) throw new UserError('Choose a person.');
      const { name, accountId } = settings.people[i];
      settings.people[i] = { name: 'Former member ' + (i + 1), role: '', access: 'member', skills: [], accountId: null, pmProjects: [], archived: true, days: [0, 1, 2, 3, 4], hoursPerDay: settings.general.workdayHours };
      // Change entries name them (and the reason for their time off), so those go too.
      const changes = state.changes.filter(c => c.by !== name && !String(c.what).includes(name));
      const next = settle({ ...state, changes, privateTime: state.privateTime.filter(b => b.who !== i), leave: state.leave.filter(l => l.who !== i), leaveRequests: state.leaveRequests.filter(r => r.who !== i) }, settings, ctx.today);
      logChange(next, 'Admin', 'Removed the personal data of former member ' + (i + 1));
      await savePlan(next, settings, ctx.today, state.rev);
      await store.set('settings', settings);
      await store.set('plan-undo', {}); // the copy kept for undo still holds their absences
      if (accountId) await forgetSap(accountId);
      return api.getSettings(ctx);
    },

    async refresh(ctx, { range } = {}) {
      const { settings, state } = await load(ctx.today);
      const me = identify(settings, ctx.accountId);
      await doRefresh(settings, state, ctx.today, await jiraProjectsFor(ctx, settings, me), me?.name ?? 'Admin');
      await readSync(settings).catch(e => console.error('readSync', e));
      await readReleases(settings).catch(e => console.error('readReleases', e));
      return workspace(ctx, undefined, range);
    },

    /** Team manager: measure monthly loads from the hours logged in the last complete months. */
    async measureLoads(ctx, { range } = {}) {
      const { settings, state } = await load(ctx.today), me = identify(settings, ctx.accountId);
      if (me?.access !== 'team' && !(await ctx.isAdmin())) throw new UserError('Only the team manager can measure monthly loads.');
      if (settings.demo) throw new UserError('Measuring logged hours works in live mode.');
      await saveLoads(settings, state, ctx.today, me?.name ?? 'Admin');
      return workspace(ctx, undefined, range);
    },

    /** Learn from time logged on finished Jira issues. Separate from refresh so refresh stays fast. */
    async importHistory(ctx) {
      const { settings, state } = await load(ctx.today);
      const active = await jiraProjectsFor(ctx, settings, identify(settings, ctx.accountId));
      // shortcut: the 1000 most recently resolved issues only; page in batches (async events) if a site needs more.
      const done = await searchAll('project in (' + active.map(p => '"' + p.jiraKey + '"').join(',') + ') AND statusCategory = Done AND timespent > 0 AND resolved >= -' + settings.general.historyMonths * 30 + 'd ORDER BY resolved DESC', issueFields(settings), 1000);
      const relay = state.completed.filter(c => c.source !== 'jira'), recorded = new Set(relay.map(c => c.id).filter(Boolean));
      // A task finished in Delivery Hub Teams is already in history; its Jira time would count it twice.
      const fromJira = historyFromIssues(done.map(issue => ({ p: projectOf(settings, issue.fields), issue })).filter(x => x.p !== undefined), settings).filter(h => !recorded.has(h.id));
      const next = { ...state, completed: [...relay, ...fromJira] };
      logChange(next, 'Admin', 'Imported ' + fromJira.length + ' finished issues as estimation history');
      await savePlan(next, settings, ctx.today, state.rev);
      return { imported: fromJira.length };
    },

    async jiraProjects(ctx, { query } = {}) {
      await configure(ctx, await settingsOf());
      if (!jira) return { projects: [] };
      return { projects: (await jira.projects(String(query ?? '').trim().slice(0, 100))).values.map(p => ({ key: p.key, name: p.name })) };
    },

    /** Work types of these Jira projects, to plan each as a task type. Projects Jira will not show are listed apart. */
    async jiraWorkTypes(ctx, { keys } = {}) {
      await configure(ctx, await settingsOf());
      if (!jira) return { workTypes: [], failed: [] };
      const wanted = [...new Set((Array.isArray(keys) ? keys : []).map(String))].filter(k => /^[A-Z][A-Z0-9_]{0,19}$/.test(k)).slice(0, 50);
      const used = new Map(), failed = [];
      for (const key of wanted) {
        const project = await jira.project(key).catch(() => null);
        if (!project) { failed.push(key); continue; }
        for (const t of project.issueTypes ?? []) used.set(t.name, [...(used.get(t.name) ?? []), key]);
      }
      return { workTypes: [...used].map(([name, projects]) => ({ name, projects })).sort((a, b) => a.name.localeCompare(b.name)), failed };
    },

    /** Open issues of one Jira project (with the caller's access), to choose where time off and internal work are logged. */
    async jiraIssues(ctx, { project } = {}) {
      await configure(ctx, await settingsOf());
      if (!jira) return { issues: [] };
      if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(String(project ?? ''))) throw new UserError('Choose a Jira project.');
      const issues = await searchAll('project = "' + project + '" AND statusCategory != Done ORDER BY key ASC', ['summary'], 100);
      return { issues: issues.map(i => ({ key: i.key, summary: String(i.fields?.summary ?? '').slice(0, 80) })) };
    },

    /** Jira custom fields, to split a shared Jira project by one of them. */
    async jiraFields(ctx) {
      await configure(ctx, await settingsOf());
      if (!jira) return { fields: [] };
      return { fields: (await jira.fields()).filter(f => f.custom).map(f => ({ id: f.id, name: f.name, type: f.schema?.type })).sort((a, b) => a.name.localeCompare(b.name)) };
    },

    async checkTeamDateField(ctx, { project, field }) {
      const settings = await settingsOf();
      await configure(ctx, settings);
      if (!jira || settings.demo) throw new UserError('Switch to live Jira data to check a field.');
      if (!/^customfield_\d{1,10}$/.test(field) || !/^[A-Z][A-Z0-9_]{0,19}$/.test(project) || !settings.projects.some(p => !p.archived && p.jiraKey === project)) {
        throw new UserError('Choose a date field and a saved Jira project.');
      }
      const fields = await jira.fields();
      if (!fields.some(f => f.id === field && f.schema?.type === 'date')) throw new UserError('Choose a Jira Date picker field.');
      const { issues } = await jira.search({ jql: 'project = "' + project + '" AND statusCategory != Done ORDER BY updated DESC', fields: [field], maxResults: 1 });
      const sample = issues?.[0];
      if (!sample) throw new UserError('No open Jira issue is visible in this project.');
      const editable = await jira.issueEditFields(sample.key);
      if (!Object.hasOwn(editable ?? {}, field)) throw new UserError('The field is unavailable for editing on ' + sample.key + '. Check its Jira field context, edit screen, and your Edit Issues permission.');
      return { issue: sample.key };
    },

    /** People assigned to recent work in these Jira projects (open, or resolved in the last 90 days), to add a team in one go. */
    async jiraAssignees(ctx, { keys } = {}) {
      await configure(ctx, await settingsOf());
      if (!jira) return { users: [] };
      const wanted = [...new Set((Array.isArray(keys) ? keys : []).map(String))].filter(k => /^[A-Z][A-Z0-9_]{0,19}$/.test(k)).slice(0, 50);
      if (!wanted.length) throw new UserError('Connect a Jira project first.');
      const jql = 'project in (' + wanted.map(k => '"' + k + '"').join(', ') + ') AND assignee is not EMPTY AND (statusCategory != Done OR resolved >= -90d) ORDER BY updated DESC';
      const users = new Map();
      for (const i of await searchAll(jql, ['assignee'], 1000)) { const u = i.fields?.assignee; if (u?.accountId && u.accountType === 'atlassian') users.set(u.accountId, u.displayName); }
      return { users: [...users].map(([accountId, name]) => ({ accountId, name })).sort((a, b) => a.name.localeCompare(b.name)) };
    },

    async searchUsers(ctx, { query }) {
      await configure(ctx, await settingsOf());
      if (!jira) return { users: [] };
      const q = String(query || '').trim().slice(0, 100);
      if (q.length < 2) return { users: [] };
      return { users: (await jira.users(q)).filter(u => u.accountType === 'atlassian').map(u => ({ accountId: u.accountId, name: u.displayName })) };
    }
  };

  /** Checks shared by refresh and history import; returns the connected, active projects. */
  async function jiraProjectsFor(ctx, settings, me) {
    if (settings.demo) throw new UserError('Switch Delivery Hub Teams to live mode in settings to read from Jira.');
    if (me?.access !== 'team' && !(await ctx.isAdmin())) throw new UserError('Only the team manager can read from Jira.');
    if (!jira) throw new UserError('Jira is only available when Delivery Hub Teams runs inside Jira.');
    const active = activeProjects(settings);
    if (!active.length) throw new UserError('Connect at least one Jira project in Delivery Hub Teams settings.');
    return active;
  }

  /** All pages of a search. Stops quietly at `limit`, or refuses past OPEN_MAX when no limit is given (more never fits the plan's storage). */
  async function searchAll(jql, fields, limit) {
    const issues = [];
    let nextPageToken;
    do {
      const page = await jira.search({ jql, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) });
      issues.push(...page.issues);
      nextPageToken = page.isLast ? undefined : page.nextPageToken;
      if (limit && issues.length >= limit) return issues.slice(0, limit);
      if (!limit && issues.length > OPEN_MAX) throw tooManyOpen();
    } while (nextPageToken);
    return issues;
  }

  /**
   * Scheduled job (every 5 minutes), with the app's own Jira access. Not reachable from the browser.
   * A one-issue search checks whether anything changed since the last refresh; the full refresh runs only then,
   * and at least hourly so deleted or moved issues (which an "updated" search can't see) also drop out.
   */
  async function autoRefresh(now = Date.now()) {
    const day = today(), { settings, state } = await load(day), active = activeProjects(settings);
    if (settings.demo || !jira || !active.length) return { skipped: true };
    // After a failure the next try waits the hour too, whatever changed in Jira: a refresh that keeps failing would rerun every 5 minutes.
    const failed = await store.get('refresh-failed'), minutes = Math.ceil((now - Math.max(Date.parse((await refreshedAt(state)) ?? '') || 0, Date.parse(failed?.at ?? '') || 0)) / 60000);
    let changed = minutes >= 60;
    try {
      if (!changed && !failed?.at) {
        // Other Jira projects are left out (the hourly refresh reads them): a mistyped or deleted key would fail this search.
        const scope = 'project in (' + active.map(p => '"' + p.jiraKey + '"').join(',') + ')';
        changed = !!(await jira.search({ jql: scope + ' AND updated >= -' + (minutes + 1) + 'm', fields: ['id'], maxResults: 1 })).issues?.length;
      }
      if (changed) await doRefresh(settings, state, day, active, 'Automatic refresh');
    } catch (e) {
      // Sync and releases are still read below. A save race just retries in 5 minutes; anything else is shown to the team manager.
      console.error('autoRefresh', e);
      if (e.code !== 'stale') await store.set('refresh-failed', { at: new Date(now).toISOString(), error: e instanceof UserError ? e.message : 'Something went wrong. Ask an admin to check the app logs.' });
      changed = false;
    }
    await readSync(settings).catch(e => console.error('readSync', e));
    await readReleases(settings).catch(e => console.error('readReleases', e));
    // Monthly loads are measured once a month, after it closes; a failing measurement (too many issues, say) is tried again the next day.
    // Marked before it runs: a measurement the function timeout kills writes nothing after. A success makes the loads current, so the mark is moot.
    if (loadsStale(settings, state, day) && (await store.get('loads-failed')) !== day) {
      await store.set('loads-failed', day);
      await saveLoads(settings, (await load(day)).state, day, 'Automatic refresh').catch(e => console.error('measureLoads', e));
    }
    return changed ? { refreshed: true } : { skipped: true };
  }

  /** After a change in live mode: move the Jira status on start and finish, and tell owners whose plan changed. Returns a warning or ''. */
  async function jiraFollowUp(settings, before, after, op, model) {
    if (!liveTime(settings)) return '';
    const g = settings.general, notes = [];
    const id = op.kind === 'start' ? op.taskId : op.kind === 'draft' && op.v?.kind === 'finish' ? op.v.taskId : null;
    const t = id && after.tasks.find(t => t.id === id && t.key), target = op.kind === 'start' ? g.startStatus : g.doneStatus;
    if (t && target) notes.push(await moveStatus(t.key, target));
    if (g.notifyChanges) notes.push(await notifyOwners(settings, before, after, model));
    return notes.filter(Boolean).join(' ');
  }

  async function moveStatus(key, name) {
    const same = x => String(x ?? '').toLowerCase() === name.toLowerCase();
    try {
      if (same(await jira.status(key))) return '';
      const to = (await jira.transitions(key)).find(x => same(x.to?.name) || same(x.name));
      if (!to) return key + ' stays in its Jira status: its workflow has no step to “' + name + '” from there.';
      await jira.transition(key, to.id);
      return '';
    } catch (e) {
      return key + ' was not moved to “' + name + '” in Jira. ' + (e instanceof UserError ? e.message : '');
    }
  }

  /** A Jira comment, mentioning the people concerned, on each issue that changed owner or now finishes on a later day. */
  async function notifyOwners(settings, before, after, model) {
    const a = model.schedule(before), b = model.schedule(after), day = x => Math.floor((x - 1) / model.spd);
    const changed = after.tasks.map(t => [t, a.get(t.id), b.get(t.id)])
      .filter(([t, x, y]) => t.key && t.actual == null && x && Number.isFinite(y.end) && (x.who !== y.who || (Number.isFinite(x.end) && day(y.end) > day(x.end))));
    let failed = 0;
    // shortcut: at most 20 comments per change, one at a time; a change that moves more tasks only comments on the first 20.
    for (const [t, x, y] of changed.slice(0, 20)) {
      const moved = x.who !== y.who;
      const text = 'Team plan update: ' + (moved ? 'now planned for ' + model.who(y.who).name + ' (was ' + model.who(x.who).name + '), ' + model.span(y.start, y.end - 1) : 'forecast finish moved from ' + model.fmt(x.end - 1) + ' to ' + model.fmt(y.end - 1)) + '.';
      const ids = [...new Set([settings.people[y.who]?.accountId, moved ? settings.people[x.who]?.accountId : null].filter(Boolean))];
      try { await jira.addComment(t.key, mentionDoc(ids, text)); } catch (e) { failed++; console.error('comment', t.key, e); }
    }
    return failed ? failed + ' Jira comment' + (failed === 1 ? '' : 's') + ' about the plan change could not be added.' : '';
  }

  /** Whether this account can open this team's planner: 'demo', 'member' or null. */
  async function memberOf(accountId) {
    const settings = await settingsOf();
    return settings.demo ? 'demo' : settings.people.some(p => p.accountId === accountId && !p.archived) ? 'member' : null;
  }
  /** Whether this account is the team manager of this live team, so may change its settings. */
  const manages = async accountId => { const s = await settingsOf(); return !s.demo && identify(s, accountId)?.access === 'team'; };

  /** Single entry point: expected problems become { error }, anything else is logged and hidden. */
  async function handle(name, ctx, payload) {
    if (!Object.hasOwn(api, name)) return { error: 'Unknown request.' };
    return guard(name, () => api[name]({ ...ctx, today: pickDay(payload?.today, today()) }, payload ?? {}));
  }
  return { ...api, handle, autoRefresh, memberOf, manages, settingsOf };
}

async function guard(name, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError) return { error: e.message, code: e.code };
    console.error(name, e);
    return { error: 'Something went wrong. Try again, or ask an admin to check the app logs.' };
  }
}

/**
 * Delivery Hub Teams for one or more teams. Each team has its own settings, plan and timesheets; requests name the team (`payload.team`).
 * The first team keeps the original storage keys, so a site that never adds a team sees no change.
 */
export function createService({ store, jira, today = utcToday }) {
  const scoped = id => (id === 't0' ? store : { get: k => store.get(id + ':' + k), set: (k, v) => store.set(id + ':' + k, v), claim: k => store.claim(id + ':' + k) });
  const services = new Map(), team = id => services.get(id) ?? services.set(id, createTeamService({ store: scoped(id), jira, today, forgetSap })).get(id);
  const teams = async () => (await store.get('teams')) ?? [{ id: 't0', name: 'Team' }];
  const admin = async ctx => { if (!(await ctx.isAdmin())) throw new UserError('Only Jira administrators and app managers can change Delivery Hub Teams settings.'); };
  const managers = async () => (await store.get('managers')) ?? { users: [], groups: [] };
  /** App managers get a Jira admin's rights wherever ctx.isAdmin() is checked. Asked at most once per request. isJiraAdmin: Jira admins only. */
  const withManagers = ctx => {
    let asked;
    const check = async () => {
      if (await ctx.isAdmin()) return true;
      const m = await managers();
      return m.users.some(u => u.accountId === ctx.accountId) || (m.groups.length > 0 && !!jira && (await jira.myGroups()).some(g => m.groups.includes(g)));
    };
    return { ...ctx, isAdmin: () => (asked ??= check()), isJiraAdmin: ctx.isAdmin };
  };
  const teamName = v => { const n = String(v ?? '').trim().slice(0, 60); if (!n) throw new UserError('Enter a team name.'); return n; };

  const routes = {
    // Admins see every team and the app managers; a team manager only the teams they manage.
    async listTeams(ctx) {
      const list = await teams();
      if (await ctx.isAdmin()) return { teams: list, managers: await managers() };
      const mine = (await Promise.all(list.map(async t => (await team(t.id).manages(ctx.accountId)) && t))).filter(Boolean);
      if (!mine.length) throw new UserError('Only Jira administrators, app managers and team managers can change Delivery Hub Teams settings.');
      return { teams: mine };
    },
    async addTeam(ctx, { name }) {
      await admin(ctx);
      const list = await teams();
      if (list.length >= 50) throw new UserError('At most 50 teams are supported.');
      const title = teamName(name);
      // ids are never reused (teams are not deleted); the create-only claim keeps two admins adding at once from getting the same one.
      let n = list.length;
      while (list.some(t => t.id === 't' + n) || !(await store.claim('team-id:t' + n))) n++;
      // Two admins adding at once: the later write drops the other's team, so check and add it again.
      const entry = { id: 't' + n, name: title }, has = list => list.some(t => t.id === entry.id);
      let next = await teams();
      for (let i = 0; i < 3 && !has(next); i++) { await store.set('teams', [...next, entry]); next = await teams(); }
      if (!has(next)) throw new UserError('Someone else changed the teams at the same moment. Try again.', 'stale');
      return { teams: next };
    },
    /** Jira admins and app managers: who else has their rights. */
    async saveManagers(ctx, { managers: input, base }) {
      await admin(ctx);
      const next = validateManagers(input);
      // base: the list the page started from, so a page left open cannot bring back someone another admin removed.
      if (JSON.stringify(await managers()) !== JSON.stringify(base)) throw new UserError('Someone else changed the app managers. Check the list and try again.', 'stale');
      await store.set('managers', next);
      return { managers: next };
    },
    async renameTeam(ctx, { team: id, name }) {
      await admin(ctx);
      const list = await teams();
      if (!list.some(t => t.id === id)) throw new UserError('Choose a team.');
      const next = list.map(t => (t.id === id ? { ...t, name: teamName(name) } : t));
      await store.set('teams', next);
      return { teams: next };
    },
    /** The issue panel looks for the issue in every team's plan. */
    async issuePlan(ctx, payload) {
      for (const t of await teams()) { const r = await team(t.id).handle('issuePlan', ctx, payload); if (r.planned) return { ...r, team: t.name, teamId: t.id }; }
      return { planned: false };
    },
    /** Opens the requested team if the caller is on it, else their first team (live membership before demo teams). */
    async getWorkspace(ctx, payload) {
      const list = await teams(), seen = await Promise.all(list.map(async t => ({ ...t, as: await team(t.id).memberOf(ctx.accountId) })));
      const open = seen.filter(t => t.as), id = open.some(t => t.id === payload.team) ? payload.team : (open.find(t => t.as === 'member') ?? open[0] ?? list[0]).id;
      const ws = await team(id).handle('getWorkspace', ctx, payload);
      // admin: the planner offers settings to Jira admins and app managers, who may not be team managers.
      return ws.error ? ws : { ...ws, team: id, teams: open.map(({ id, name }) => ({ id, name })), admin: await ctx.isAdmin().catch(() => false) };
    },

    // ---- SAP timesheet export: company-wide, across every live team (docs/plans/2026-11-29-sap-timesheet-export-design.md) ----
    /** Settings, and the timesheets of a period ('YYYY-MM-A' or 'YYYY-MM-B'; default: the latest one to export). */
    async getSap(ctx, payload) {
      const day = pickDay(payload.today, today()), sap = await sapSettings(), live = await liveTeams(), access = await sapAccess(ctx, sap, live);
      const p = payload.period ? period(payload.period) : defaultPeriod(day);
      const base = { access: access.exporter ? 'export' : 'view', admin: access.admin, rules: sap.rules, exportGroup: sap.exportGroup, period: p, today: day };
      if (!live.length || !jira) return { ...base, sheets: [], problems: [], exported: null, notLive: true };
      const built = await sapBuild(sap, live, p, access), sent = await store.get('sap-export:' + p.key);
      // Changes are for the SAP person; a project manager's merged "Time off" rows would all look changed.
      return { ...base, ...built, exported: sent ? { at: sent.at, changes: access.exporter ? changesSince(sent.cells, built.sheets) : [] } : null };
    },
    /** Cost center rules (exporters) and the export group (Jira admins). Each rule's JQL is checked by Jira first. */
    async saveSap(ctx, payload) {
      const sap = await sapSettings(), access = await sapAccess(ctx, sap, await liveTeams());
      if (!access.exporter) throw new UserError('Only the SAP export group and Jira administrators can change the cost center rules.');
      const next = validateSap({ rules: payload.rules, exportGroup: access.admin ? payload.exportGroup : sap.exportGroup });
      if (jira && next.rules.length) {
        const { queries = [] } = await jira.parseJql(next.rules.map(ruleJql));
        queries.forEach((q, i) => { if (q.errors?.length) throw new UserError(next.rules[i].name + ': ' + q.errors[0]); });
      }
      await store.set('sap', { ...(await sapSettings()), ...next }); // read again: keeps the list of exports an export added meanwhile
      return { rules: next.rules, exportGroup: next.exportGroup };
    },
    /** Jira projects and their work types, to pick in the cost center rules. Exporters only. */
    async sapProjects(ctx) {
      const sap = await sapSettings(), access = await sapAccess(ctx, sap, await liveTeams());
      if (!access.exporter || !jira) return { projects: [] };
      return { projects: (await jira.allProjects()).map(p => ({ key: p.key, name: p.name, types: [...new Set((p.issueTypes ?? []).map(t => t.name))].sort() })) };
    },
    /** The timesheets to send to SAP. What is returned is stored, so later changes to the period can be listed. */
    async exportSap(ctx, payload) {
      const sap = await sapSettings(), live = await liveTeams(), access = await sapAccess(ctx, sap, live);
      if (!access.exporter) throw new UserError('Only the SAP export group and Jira administrators can export to SAP.');
      if (!live.length || !jira) throw new UserError('The SAP export reads Jira work logs, so it needs at least one live team.');
      const p = period(payload.period), built = await sapBuild(sap, live, p, access);
      // shortcut: one storage key per period holds every person's cells; past ~300 people it nears the 240 KB limit, then split it by person.
      await store.set('sap-export:' + p.key, { at: new Date().toISOString(), by: ctx.accountId, cells: snapshotOf(built.sheets) });
      // Listed so Remove personal data can find them; read again to keep a rule change saved meanwhile.
      const now = await sapSettings();
      if (!(now.exported ?? []).includes(p.key)) await store.set('sap', { ...now, exported: [...(now.exported ?? []), p.key] });
      return { period: p, ...built };
    }
  };

  // ---- SAP export helpers ----
  const SAP_ISSUES = 2000; // issues with time logged in one half-month period that one request reads
  const sapSettings = async () => (await store.get('sap')) ?? { rules: [], exportGroup: '' };
  const liveTeams = async () => (await Promise.all((await teams()).map(t => team(t.id).settingsOf()))).filter(s => !s.demo);
  /** Remove personal data: the person's rows in every stored SAP export. */
  async function forgetSap(accountId) {
    for (const k of (await sapSettings()).exported ?? []) {
      const x = await store.get('sap-export:' + k);
      if (x?.cells?.[accountId] || x?.by === accountId) { delete x.cells[accountId]; await store.set('sap-export:' + k, { ...x, by: x.by === accountId ? null : x.by }); }
    }
  }
  const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

  /**
   * What the caller may do with the SAP export. Exporters (Jira admins and the export group) see everyone: visible is null.
   * Team managers and project managers see their teams' people: visible maps accountId → hide the reason for time off (project managers only).
   */
  async function sapAccess(ctx, sap, live) {
    const admin = await ctx.isAdmin();
    const exporter = admin || (!!sap.exportGroup && !!jira && (await jira.myGroups()).includes(sap.exportGroup));
    if (exporter) return { admin, exporter, visible: null };
    const visible = new Map();
    for (const s of live) {
      const me = s.people.find(p => p.accountId === ctx.accountId && !p.archived);
      if (me?.access !== 'team' && me?.access !== 'pm') continue;
      for (const p of s.people) if (p.accountId && !p.archived) visible.set(p.accountId, (visible.get(p.accountId) ?? true) && me.access === 'pm');
    }
    if (!visible.size) throw new UserError('The SAP export is for the SAP export group, Jira administrators, team managers and project managers.');
    return { admin, exporter, visible };
  }

  /** Every page of a search; refuses past `cap` issues rather than export a partial period. */
  async function searchCapped(jql, fields, cap, tooMany) {
    const out = [];
    let nextPageToken;
    do {
      const page = await jira.search({ jql, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) });
      out.push(...page.issues);
      if (out.length > cap) throw new UserError(tooMany);
      nextPageToken = page.isLast ? undefined : page.nextPageToken;
    } while (nextPageToken);
    return out;
  }

  /** Jira work logs in the period, by `authors` (null: by anyone). Logs on a team's time-off issues carry the leave reason. */
  async function sapLogs(live, p, authors) {
    const absence = new Map();
    for (const s of live) for (const r of ['', ...LEAVE_REASONS]) { const k = absenceIssue(s.general, r); if (k && !absence.has(k)) absence.set(k, r); }
    const range = 'worklogDate >= "' + p.from + '" AND worklogDate <= "' + p.to + '"';
    const queries = authors ? chunks(authors, 50).map(ids => 'worklogAuthor in (' + ids.map(id => '"' + id + '"').join(',') + ') AND ' + range) : [range];
    const tooMany = 'More than ' + SAP_ISSUES + ' issues have time logged from ' + p.from + ' to ' + p.to + '. The SAP export cannot read that many in one go yet.';
    const issues = new Map();
    for (const jql of queries) for (const issue of await searchCapped(jql, ['worklog'], SAP_ISSUES, tooMany)) issues.set(issue.id, issue);
    if (issues.size > SAP_ISSUES) throw new UserError(tooMany);
    const who = authors && new Set(authors), names = new Map(), logs = [], after = Date.parse(p.from) - DAY_MS, before = Date.parse(p.to) + 2 * DAY_MS;
    const list = [...issues.values()];
    // shortcut: one request per issue with more than 20 work logs, 8 at a time, as jiraWorklogs does; use /worklog/updated if a period outgrows the 25 s limit.
    for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(async issue => {
      const inline = issue.fields?.worklog, all = inline?.worklogs && inline.total <= inline.worklogs.length ? inline.worklogs : await jira.worklogs(issue.id, after, before);
      for (const w of all) {
        const accountId = w.author?.accountId, date = String(w.started).slice(0, 10);
        if (!accountId || date < p.from || date > p.to || (who && !who.has(accountId))) continue;
        names.set(accountId, w.author.displayName ?? accountId);
        logs.push({ accountId, issueKey: issue.key, date, minutes: Math.round(w.timeSpentSeconds / 60), reason: absence.has(issue.key) ? absence.get(issue.key) : null });
      }
    }));
    return { logs, names };
  }

  /** { issueKey: [indexes of the rules whose JQL finds it] }. */
  async function sapMatches(rules, keys) {
    const matches = {}, jobs = [...rules.entries()].flatMap(([i, r]) => chunks(keys, 100).map(part => [i, r, part])), found = [];
    // 8 searches at a time, as sapLogs reads work logs: one after another, many rules pass the 25 s limit.
    for (let k = 0; k < jobs.length; k += 8) found.push(...(await Promise.all(jobs.slice(k, k + 8).map(([, r, part]) => searchCapped('(' + ruleJql(r) + ') AND key in (' + part.join(',') + ')', ['summary'], 100, '')
      .catch(e => { throw new UserError('Cost center rule "' + r.name + '": Jira could not run its search. ' + (e instanceof UserError ? e.message : '')); })))));
    jobs.forEach(([i], k) => { for (const issue of found[k]) (matches[issue.key] ??= []).push(i); }); // in rule order, as before
    return matches;
  }

  /** People with their working hours: team members first (the first team that lists them), then anyone else who logged time. */
  function sapPeople(live, names) {
    const people = new Map();
    for (const s of live) for (const p of s.people) if (p.accountId && !p.archived && !people.has(p.accountId))
      people.set(p.accountId, { accountId: p.accountId, name: p.name, hoursPerDay: p.hoursPerDay ?? s.general.workdayHours, days: p.days ?? [0, 1, 2, 3, 4], holidays: s.holidays ?? [], inTeam: true });
    for (const [accountId, name] of names) if (!people.has(accountId)) people.set(accountId, { accountId, name, hoursPerDay: 8, days: [0, 1, 2, 3, 4], holidays: [], inTeam: false });
    return [...people.values()];
  }

  async function sapBuild(sap, live, p, access) {
    const { logs, names } = await sapLogs(live, p, access.visible ? [...access.visible.keys()] : null);
    const matches = await sapMatches(sap.rules, [...new Set(logs.filter(l => l.reason == null).map(l => l.issueKey))]);
    const people = sapPeople(live, names).filter(x => !access.visible || access.visible.has(x.accountId)).map(x => ({ ...x, hideReason: access.visible?.get(x.accountId) ?? false }));
    return buildTimesheets({ logs, rules: sap.rules, matches, people, period: p });
  }

  async function handle(name, ctx, payload = {}) {
    ctx = withManagers(ctx);
    if (Object.hasOwn(routes, name)) return guard(name, () => routes[name](ctx, payload ?? {}));
    const list = await teams().catch(() => null);
    if (!list) return { error: 'Something went wrong. Try again, or ask an admin to check the app logs.' };
    const id = payload?.team ?? 't0';
    if (!list.some(t => t.id === id)) return { error: 'This team no longer exists. Reload the page.' };
    return team(id).handle(name, ctx, payload);
  }

  /** Scheduled refresh of every team; one team failing does not stop the others. */
  async function autoRefresh(now = Date.now()) {
    let refreshed = false;
    for (const t of await teams()) {
      try { refreshed = (await team(t.id).autoRefresh(now)).refreshed || refreshed; } catch (e) { console.error('autoRefresh', t.id, e); }
    }
    return refreshed ? { refreshed: true } : { skipped: true };
  }
  return { handle, autoRefresh };
}

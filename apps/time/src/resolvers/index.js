import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { DEFAULT_CFG } from '../lib/duration.js';
import { sumWorklogs, nextRemaining, buildFieldValue, canChangeWorklog } from '../lib/worklog.js';

// Every write is done asApp (worklogs live in app storage, the field value through the app-only field API),
// so each resolver checks the caller's Jira permissions first with asUser.
// The one exception: each worklog's copy in Jira's own work log is written asUser, so its author is the person.

const resolver = new Resolver();
const worklogStore = () => kvs.entity('worklog');

const PERMISSIONS = [
  'BROWSE_PROJECTS', 'WORK_ON_ISSUES', 'EDIT_ISSUES',
  'EDIT_OWN_WORKLOGS', 'EDIT_ALL_WORKLOGS', 'DELETE_OWN_WORKLOGS', 'DELETE_ALL_WORKLOGS',
].join(',');

class UserError extends Error {}

async function jira(asWho, path, init) {
  const res = await asWho.requestJira(path, init);
  if (!res.ok) throw new Error(`Jira ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

async function permissionsFor(issueId) {
  const { permissions } = await jira(api.asUser(), route`/rest/api/3/mypermissions?issueId=${issueId}&permissions=${PERMISSIONS}`);
  return Object.fromEntries(Object.entries(permissions).map(([key, p]) => [key, p.havePermission]));
}

async function requirePermission(issueId, check, message) {
  const perms = await permissionsFor(issueId);
  if (!check(perms)) throw new UserError(message);
  return perms;
}

async function fieldConfig(fieldId, issueId) {
  try {
    const { values } = await jira(api.asApp(), route`/rest/api/3/app/field/${fieldId}/context/configuration?issueId=${issueId}`);
    return { ...DEFAULT_CFG, ...values?.[0]?.configuration };
  } catch (e) {
    console.warn(`No config for ${fieldId} on ${issueId}, using defaults`, e.message);
    return DEFAULT_CFG;
  }
}

const uniq = (values) => [...new Set(values)];

// --- the copy in Jira's own work log ---
// Jira's work log is the one source of hours for the SAP timesheet export (Delivery Hub Teams), so every worklog here
// gets a copy there: worked time by default, charged time if the field context says so. A worklog with
// jiraWorklogId undefined was saved before copies existed and is never copied; '' means "no copy" (under a minute).
const copySeconds = (log, cfg) => (cfg.copyToJira === 'charged' ? log.chargedSeconds : log.timeSpentSeconds);
const copyBody = (log, seconds) => JSON.stringify({
  timeSpentSeconds: seconds,
  started: `${log.started}T12:00:00.000+0000`, // noon UTC keeps the day the same in every nearby time zone
  comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `Delivery Hub Time${log.comment ? `: ${log.comment}` : ''}` }] }] },
});
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const copyFailed = (e, what = 'saved') => new UserError(`Jira did not accept the change to the copy in its own work log, so nothing was ${what}. Check that time tracking is on in Jira. (${e.message.slice(0, 200)})`);

/** Adds, changes or deletes the copy so it matches `log`; returns the copy's id ('' for none). Runs as the user. */
async function syncCopy(issueId, log, cfg) {
  const seconds = copySeconds(log, cfg), copyId = log.jiraWorklogId;
  if (copyId === undefined) return undefined; // saved before copies existed
  const leave = 'adjustEstimate=leave&notifyUsers=false'; // Jira's own estimate is not this app's to change
  try {
    if (copyId && seconds >= 60) {
      try {
        await jira(api.asUser(), route`/rest/api/3/issue/${issueId}/worklog/${copyId}?${leave}`, { method: 'PUT', headers: JSON_HEADERS, body: copyBody(log, seconds) });
        return copyId;
      } catch (e) {
        if (!e.message.startsWith('Jira 404')) throw e; // deleted in Jira: add it again below
      }
    } else if (copyId) {
      await removeCopy(issueId, copyId);
      return '';
    }
    if (seconds < 60) return ''; // Jira's work log needs at least a minute
    const created = await jira(api.asUser(), route`/rest/api/3/issue/${issueId}/worklog?${leave}`, { method: 'POST', headers: JSON_HEADERS, body: copyBody(log, seconds) });
    return String(created.id);
  } catch (e) {
    throw copyFailed(e);
  }
}

async function removeCopy(issueId, copyId) {
  try {
    await jira(api.asUser(), route`/rest/api/3/issue/${issueId}/worklog/${copyId}?adjustEstimate=leave&notifyUsers=false`, { method: 'DELETE' });
  } catch (e) {
    if (!e.message.startsWith('Jira 404')) throw e; // already gone
  }
}

// Reads every page of a storage query (a page holds at most 100 rows) as { id, ...worklog }.
async function queryAll(query) {
  const all = [];
  let cursor;
  do {
    const page = await (cursor ? query.cursor(cursor) : query).getMany();
    all.push(...page.results.map((r) => ({ id: r.key, ...r.value })));
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

const issueWorklogs = (issueId) =>
  queryAll(worklogStore().query().index('by-issue', { partition: [String(issueId)] }).limit(100));

async function fieldNames(fieldIds) {
  if (!fieldIds.length) return {};
  const fields = await jira(api.asApp(), route`/rest/api/3/field`);
  return Object.fromEntries(fields.map((f) => [f.id, f.name]));
}

async function displayNames(accountIds) {
  const names = {};
  for (let i = 0; i < accountIds.length; i += 50) { // user/bulk accepts a limited number of ids per call
    const params = new URLSearchParams(accountIds.slice(i, i + 50).map((a) => ['accountId', a]));
    params.set('maxResults', '50');
    const { values } = await jira(api.asApp(), route`/rest/api/3/user/bulk?${params}`);
    for (const u of values) names[u.accountId] = u.displayName;
  }
  return names;
}

// shortcut: two saves at the same moment can both read the old remaining; add a kvs transaction if it bites.
async function recalcField(issueId, fieldId, { deltaSpent = 0, remaining, original } = {}) {
  const [issue, cfg, logs] = await Promise.all([
    jira(api.asApp(), route`/rest/api/3/issue/${issueId}?fields=${fieldId}`),
    fieldConfig(fieldId, issueId),
    issueWorklogs(issueId),
  ]);
  const current = issue.fields?.[fieldId] ?? {};
  const originalEstimateSeconds = original !== undefined ? original : current.originalEstimateSeconds;
  // Setting the first estimate also sets remaining, as Jira's own time tracking does.
  const startRemaining = current.remainingEstimateSeconds ?? (original != null ? original : undefined);
  const value = buildFieldValue({
    originalEstimateSeconds, // null clears it: buildFieldValue leaves null values out
    remainingEstimateSeconds: remaining === null ? undefined : nextRemaining(startRemaining, deltaSpent, remaining),
    ...sumWorklogs(logs.filter((w) => w.fieldId === fieldId)),
  }, cfg);
  await jira(api.asApp(), route`/rest/api/3/app/field/${fieldId}/value`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ updates: [{ issueIds: [Number(issueId)], value }] }),
  });
  return value;
}

// --- input validation (trust boundary: everything below comes from the browser) ---
// optional: undefined means "leave as is", null means "clear" (both pass through unchanged).
const seconds = (v, name, { min = 0, optional = false } = {}) => {
  if (optional && v == null) return v;
  if (!Number.isInteger(v) || v < min) throw new UserError(`${name} must be a whole number of seconds ≥ ${min}`);
  return v;
};
const date = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new UserError('Date must be YYYY-MM-DD');
  return v;
};
const id = (v, name) => {
  if (typeof v !== 'string' && typeof v !== 'number') throw new UserError(`${name} is required`);
  if (!/^[\w-]+$/.test(String(v))) throw new UserError(`${name} is invalid`);
  return String(v);
};
const comment = (v) => String(v ?? '').slice(0, 2000);

// Wrap handlers so permission and validation problems reach the UI as { error } instead of a generic failure.
const define = (name, fn) =>
  resolver.define(name, async (req) => {
    try {
      return await fn(req.payload ?? {}, req.context);
    } catch (e) {
      if (e instanceof UserError) return { error: e.message };
      // A storage index added in a new version is built in the background for a few minutes after the deploy.
      if (e?.code === 'INDEX_IN_CREATION_STATE') return { error: 'This report is still being prepared after an app update. Try again in a few minutes.' };
      console.error(`${name} failed`, e);
      return { error: 'Something went wrong. Please try again.' };
    }
  });

define('getIssueTime', async ({ issueId }, context) => {
  issueId = id(issueId, 'issueId');
  const perms = await requirePermission(issueId, (p) => p.BROWSE_PROJECTS, 'You cannot see this issue.');
  const logs = await issueWorklogs(issueId);
  const fieldIds = uniq(logs.map((w) => w.fieldId));
  const accountIds = uniq(logs.map((w) => w.authorAccountId));

  const [names, userNames, configs] = await Promise.all([
    fieldNames(fieldIds),
    displayNames(accountIds),
    Promise.all(fieldIds.map((f) => fieldConfig(f, issueId))),
  ]);

  return {
    accountId: context.accountId,
    perms,
    fields: fieldIds.map((fieldId, i) => ({
      id: fieldId,
      name: names[fieldId] ?? fieldId,
      cfg: configs[i],
      worklogs: logs
        .filter((w) => w.fieldId === fieldId)
        .map((w) => ({ ...w, userName: userNames[w.authorAccountId] ?? w.authorAccountId })),
    })),
  };
});

define('logWork', async (p, context) => {
  const issueId = id(p.issueId, 'issueId');
  const fieldId = id(p.fieldId, 'fieldId');
  const timeSpentSeconds = seconds(p.timeSpentSeconds, 'Time spent', { min: 60 });
  const chargedSeconds = seconds(p.chargedSeconds, 'Charged');
  const remaining = seconds(p.remainingEstimateSeconds, 'Remaining', { optional: true });
  await requirePermission(issueId, (x) => x.WORK_ON_ISSUES, 'You need the "Work on issues" permission to log work.');

  const key = `${issueId}-${fieldId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const log = {
    issueId, fieldId, authorAccountId: context.accountId, started: date(p.started),
    timeSpentSeconds, chargedSeconds, comment: comment(p.comment), createdAt: new Date().toISOString(), jiraWorklogId: '',
  };
  // The copy first: if Jira refuses it, nothing is saved and the user sees why.
  log.jiraWorklogId = await syncCopy(issueId, log, await fieldConfig(fieldId, issueId));
  try {
    await worklogStore().set(key, log);
    return { value: await recalcField(issueId, fieldId, { deltaSpent: timeSpentSeconds, remaining }) };
  } catch (e) {
    // Undo the save: the user sees an error and will retry, which must not store (and bill) the work twice.
    await worklogStore().delete(key);
    if (log.jiraWorklogId) await removeCopy(issueId, log.jiraWorklogId).catch((x) => console.error('copy not removed', x));
    throw e;
  }
});

async function loadOwnWorklog(worklogId, context, action) {
  const key = id(worklogId, 'id');
  const log = await worklogStore().get(key);
  if (!log) throw new UserError('This worklog no longer exists.');
  const perms = await permissionsFor(log.issueId);
  if (!canChangeWorklog(perms, log.authorAccountId === context.accountId, action)) {
    throw new UserError(`You are not allowed to ${action} this worklog.`);
  }
  return { key, log };
}

define('updateWorklog', async (p, context) => {
  const { key, log } = await loadOwnWorklog(p.id, context, 'edit');
  const timeSpentSeconds = seconds(p.timeSpentSeconds, 'Time spent', { min: 60 });
  const next = {
    ...log,
    started: date(p.started),
    timeSpentSeconds,
    chargedSeconds: seconds(p.chargedSeconds, 'Charged'),
    comment: comment(p.comment),
  };
  const copyId = await syncCopy(log.issueId, next, await fieldConfig(log.fieldId, log.issueId));
  if (copyId !== undefined) next.jiraWorklogId = copyId;
  await worklogStore().set(key, next);
  return { value: await recalcField(log.issueId, log.fieldId, { deltaSpent: timeSpentSeconds - log.timeSpentSeconds }) };
});

define('deleteWorklog', async (p, context) => {
  const { key, log } = await loadOwnWorklog(p.id, context, 'delete');
  if (log.jiraWorklogId) await removeCopy(log.issueId, log.jiraWorklogId).catch((e) => { throw copyFailed(e, 'deleted'); });
  await worklogStore().delete(key);
  return { value: await recalcField(log.issueId, log.fieldId, { deltaSpent: -log.timeSpentSeconds }) };
});

define('setEstimate', async (p) => {
  const issueId = id(p.issueId, 'issueId');
  const fieldId = id(p.fieldId, 'fieldId');
  const original = seconds(p.originalEstimateSeconds, 'Original estimate', { optional: true });
  const remaining = seconds(p.remainingEstimateSeconds, 'Remaining', { optional: true });
  await requirePermission(issueId, (x) => x.EDIT_ISSUES, 'You need the "Edit issues" permission to change the estimate.');
  return { value: await recalcField(issueId, fieldId, { original, remaining }) };
});

define('getReport', async (p) => {
  const from = date(p.from);
  const to = date(p.to);
  if (from > to) throw new UserError('The start date must be on or before the end date.');
  // A whole site's worklogs for longer ranges outgrow the 25 s resolver limit and the response size (no paging yet).
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 92) throw new UserError('Pick a range of three months or less.');
  const projectKeys = Array.isArray(p.projectKeys) ? p.projectKeys : [];
  if (projectKeys.length > 50 || projectKeys.some((k) => typeof k !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(k))) {
    throw new UserError('Invalid project selection.');
  }

  // shortcut: loads every worklog in the range into memory (at most 3 months, see above); add paging to allow longer reports.
  const logs = await queryAll(worklogStore().query().index('by-started').where(WhereConditions.between(from, to)).limit(100));

  // Fetching as the user returns only issues they may browse, so the report never leaks hidden worklogs.
  // Deleted or hidden issues come back in issueErrors and are skipped (a JQL "id in (...)" search would fail outright).
  const issueIds = uniq(logs.map((w) => w.issueId));
  const issues = {};
  for (let i = 0; i < issueIds.length; i += 100) { // bulkfetch takes at most 100 issues per call
    const { issues: found = [] } = await jira(api.asUser(), route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueIdsOrKeys: issueIds.slice(i, i + 100), fields: ['summary', 'project'] }),
    });
    for (const issue of found) {
      if (projectKeys.length && !projectKeys.includes(issue.fields.project.key)) continue;
      issues[issue.id] = {
        issueKey: issue.key, summary: issue.fields.summary, projectKey: issue.fields.project.key, projectName: issue.fields.project.name,
      };
    }
  }

  const visible = logs.filter((w) => issues[w.issueId]);
  const [names, userNames] = await Promise.all([
    fieldNames(uniq(visible.map((w) => w.fieldId))),
    displayNames(uniq(visible.map((w) => w.authorAccountId))),
  ]);
  return {
    worklogs: visible.map((w) => ({
      ...w,
      ...issues[w.issueId],
      fieldName: names[w.fieldId] ?? w.fieldId,
      userName: userNames[w.authorAccountId] ?? w.authorAccountId,
    })),
  };
});

export const handler = resolver.getDefinitions();

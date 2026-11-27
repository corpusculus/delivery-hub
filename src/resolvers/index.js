import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { DEFAULT_CFG } from '../lib/duration.js';
import { sumWorklogs, nextRemaining, buildFieldValue, canChangeWorklog } from '../lib/worklog.js';

// Every write is done asApp (worklogs live in app storage, the field value through the app-only field API),
// so each resolver checks the caller's Jira permissions first with asUser.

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

async function issueWorklogs(issueId) {
  const all = [];
  let cursor;
  do {
    let query = worklogStore().query().index('by-issue', { partition: [String(issueId)] }).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    all.push(...page.results.map((r) => ({ id: r.key, ...r.value })));
    cursor = page.nextCursor;
  } while (cursor);
  return all;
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
    originalEstimateSeconds,
    remainingEstimateSeconds: nextRemaining(startRemaining, deltaSpent, remaining),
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
const seconds = (v, name, { min = 0, optional = false } = {}) => {
  if (optional && (v === undefined || v === null)) return undefined;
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
      console.error(`${name} failed`, e);
      return { error: 'Something went wrong. Please try again.' };
    }
  });

define('getIssueTime', async ({ issueId }, context) => {
  issueId = id(issueId, 'issueId');
  const perms = await requirePermission(issueId, (p) => p.BROWSE_PROJECTS, 'You cannot see this issue.');
  const logs = await issueWorklogs(issueId);
  const fieldIds = [...new Set(logs.map((w) => w.fieldId))];
  const accountIds = [...new Set(logs.map((w) => w.authorAccountId))];

  const [allFields, users, configs] = await Promise.all([
    fieldIds.length ? jira(api.asApp(), route`/rest/api/3/field`) : [],
    accountIds.length ? jira(api.asApp(), route`/rest/api/3/user/bulk?${new URLSearchParams(accountIds.map((a) => ['accountId', a]))}`) : { values: [] },
    Promise.all(fieldIds.map((f) => fieldConfig(f, issueId))),
  ]);
  const names = Object.fromEntries(allFields.map((f) => [f.id, f.name]));
  const userNames = Object.fromEntries(users.values.map((u) => [u.accountId, u.displayName]));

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

  const now = new Date().toISOString();
  await worklogStore().set(`${issueId}-${fieldId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, {
    issueId, fieldId, authorAccountId: context.accountId, started: date(p.started),
    timeSpentSeconds, chargedSeconds, comment: comment(p.comment), createdAt: now,
  });
  return { value: await recalcField(issueId, fieldId, { deltaSpent: timeSpentSeconds, remaining }) };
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
  await worklogStore().set(key, {
    ...log,
    started: date(p.started),
    timeSpentSeconds,
    chargedSeconds: seconds(p.chargedSeconds, 'Charged'),
    comment: comment(p.comment),
  });
  return { value: await recalcField(log.issueId, log.fieldId, { deltaSpent: timeSpentSeconds - log.timeSpentSeconds }) };
});

define('deleteWorklog', async (p, context) => {
  const { key, log } = await loadOwnWorklog(p.id, context, 'delete');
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

export const handler = resolver.getDefinitions();

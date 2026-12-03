// Forge entry point: wires the planner service to Forge storage and the Jira REST API. Resolvers act as the signed-in user;
// only the opt-in background sync (and the app's own custom fields) act as the app.
import resolverModule from '@forge/resolver';
import api, { route, getAppContext } from '@forge/api';
import { kvs } from '@forge/kvs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createService, UserError } from './service.js';
import { PROPERTY } from './jira-map.js';

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

/** Jira's own explanation of a refused request, e.g. a field missing from the edit screen. */
async function jiraMessage(res) {
  const body = await res.json().catch(() => null);
  const parts = [...(body?.errorMessages ?? []), ...Object.values(body?.errors ?? {})].filter(Boolean);
  return parts.length ? parts.join(' ') : 'Jira request failed (HTTP ' + res.status + ').';
}

const body = async res => { const text = await res.text(); return text ? JSON.parse(text) : null; };

/** The app's own custom fields, found by their manifest keys. Their values can only be written as the app. */
const FIELD_KEYS = { status: 'pm-planner-status', slack: 'pm-planner-slack' };
let appFields;
async function planFieldIds() {
  if (appFields) return appFields;
  const res = await api.asApp().requestJira(route`/rest/api/3/field`, { headers: JSON_HEADERS });
  if (!res.ok) throw new Error('Jira did not list the fields (HTTP ' + res.status + ').'); // not cached: the next save tries again
  const fields = await res.json();
  const find = key => fields.find(f => String(f.schema?.custom ?? '').endsWith('/static/' + key))?.id;
  return (appFields = { status: find(FIELD_KEYS.status), slack: find(FIELD_KEYS.slack) });
}
/** Values of the app fields, one request for all issues (grouped by value), as the app. Only called for issues the user just edited. */
async function setPlanFields(items) {
  const ids = await planFieldIds(), updates = [];
  const group = (field, valueOf) => { if (!field) return; const by = new Map(); for (const x of items) { const v = valueOf(x); by.set(v, [...(by.get(v) ?? []), Number(x.id)]); } for (const [value, issueIds] of by) updates.push({ customField: field, issueIds, value }); };
  group(ids.status, x => x.status);
  group(ids.slack, x => x.slack);
  if (!updates.length) return;
  const res = await api.asApp().requestJira(route`/rest/api/3/app/field/value?generateChangelog=false`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ updates }) });
  if (!res.ok) throw new Error('Jira refused the plan fields (HTTP ' + res.status + ').');
}

function makeJira(as = () => api.asUser()) {
  async function request(path, init = {}, { allow = [] } = {}) {
    for (let attempt = 1; ; attempt++) {
      const res = await as().requestJira(path, { headers: JSON_HEADERS, ...init });
      if (res.status === 429 && attempt < 4) {
        await new Promise(r => setTimeout(r, Math.min(Number(res.headers.get('Retry-After')) || 2 ** attempt, 10) * 1000));
        continue;
      }
      if (allow.includes(res.status)) return { status: res.status, body: await res.json().catch(() => null) };
      if (res.ok && allow.length) return { status: res.status, body: await body(res) };
      if (!res.ok) throw new UserError(res.status === 401 || res.status === 403 ? 'Jira refused access: ' + (await jiraMessage(res)) : await jiraMessage(res));
      return body(res);
    }
  }
  const send = (method, body) => ({ method, body: JSON.stringify(body) });
  return {
    search: body => request(route`/rest/api/3/search/jql`, send('POST', body)),
    async editIssue(id, body, { quiet = true } = {}) {
      // Silent edits need project admin rights; others edit with Jira's normal notifications.
      if (!quiet) return request(route`/rest/api/3/issue/${id}`, send('PUT', body));
      const silent = await request(route`/rest/api/3/issue/${id}?notifyUsers=false`, send('PUT', body), { allow: [400, 403] });
      if (silent.status === 403 || (silent?.status === 400 && /notif/i.test(JSON.stringify(silent.body)))) return request(route`/rest/api/3/issue/${id}`, send('PUT', body));
      if (silent.status === 400) throw new UserError([...(silent.body?.errorMessages ?? []), ...Object.values(silent.body?.errors ?? {})].join(' ') || 'Jira refused the change.');
      return null;
    },
    async createIssues(issueUpdates) {
      // A bulk create where every issue fails comes back as 400 with the same error list.
      const res = await request(route`/rest/api/3/issue/bulk`, send('POST', { issueUpdates }), { allow: [400] });
      return res.status === 400 ? { issues: [], errors: res.body?.errors ?? [] } : res.body;
    },
    addLink: body => request(route`/rest/api/3/issueLink`, send('POST', body)),
    issueDescription: async id => (await request(route`/rest/api/3/issue/${id}?fields=description,project`)).fields ?? {},
    /** The newest `n` comments, newest first. */
    comments: async (id, n) => (await request(route`/rest/api/3/issue/${id}/comment?orderBy=-created&maxResults=${n}`)).comments ?? [],
    addComment: (id, body) => request(route`/rest/api/3/issue/${id}/comment`, send('POST', { body })),
    deleteLink: id => request(route`/rest/api/3/issueLink/${id}`, { method: 'DELETE' }),
    fields: () => request(route`/rest/api/3/field`),
    linkTypes: async () => (await request(route`/rest/api/3/issueLinkType`)).issueLinkTypes ?? [],
    issueTypes: projectId => request(route`/rest/api/3/issuetype/project?projectId=${projectId}`),
    isSiteAdmin: async () => (await request(route`/rest/api/3/mypermissions?permissions=ADMINISTER`)).permissions?.ADMINISTER?.havePermission === true,
    groups: async () => ((await request(route`/rest/api/3/myself?expand=groups`)).groups?.items ?? []).map(g => g.name),
    worklogs: async id => { const out = []; for (let at = 0; ; at += 1000) { const r = await request(route`/rest/api/3/issue/${id}/worklog?startAt=${at}&maxResults=1000&expand=properties`); out.push(...(r.worklogs ?? [])); if (at + 1000 >= (r.total ?? 0)) return out; } },
    /** Worklogs by id with their properties, 1000 per request. */
    async worklogsById(ids) {
      const out = [];
      for (let i = 0; i < ids.length; i += 1000) out.push(...((await request(route`/rest/api/3/worklog/list?expand=properties`, send('POST', { ids: ids.slice(i, i + 1000).map(Number) }))) ?? []));
      return out;
    },
    /** Issues by key with the plan property; keys that do not exist or are hidden are left out. */
    async issuesByKey(keys) {
      const out = [];
      for (let i = 0; i < keys.length; i += 100) out.push(...((await request(route`/rest/api/3/issue/bulkfetch`, send('POST', { issueIdsOrKeys: keys.slice(i, i + 100), fields: ['project', 'summary'], properties: [PROPERTY] }))).issues ?? []));
      return out;
    },
    /** Issues by id (at most 100) with these fields and the plan property; ids that do not exist or are hidden are left out. */
    issuesById: async (ids, fields) => (await request(route`/rest/api/3/issue/bulkfetch`, send('POST', { issueIdsOrKeys: ids, fields, properties: [PROPERTY] }))).issues ?? [],
    addWorklog: (id, body) => request(route`/rest/api/3/issue/${id}/worklog?notifyUsers=false&adjustEstimate=leave`, send('POST', body)),
    updateWorklog: (id, wid, body) => request(route`/rest/api/3/issue/${id}/worklog/${wid}?notifyUsers=false&adjustEstimate=leave`, send('PUT', body)),
    users: query => request(route`/rest/api/3/user/search?query=${query}&maxResults=20`),
    /** Display names of these accounts: { accountId: name }. Ids Jira does not know are left out. */
    async userNames(ids) {
      const out = {};
      for (let i = 0; i < ids.length; i += 100) {
        const query = new URLSearchParams([['maxResults', '100'], ...ids.slice(i, i + 100).map(id => ['accountId', id])]);
        for (const u of (await request(route`/rest/api/3/user/bulk?${query}`))?.values ?? []) out[u.accountId] = u.displayName;
      }
      return out;
    },
    /** People who can be assigned issues in the project (at most 5,000). */
    async assignableUsers(projectId) {
      const out = [];
      for (let at = 0; at < 5000; at += 1000) {
        const page = (await request(route`/rest/api/3/user/assignable/search?project=${projectId}&startAt=${at}&maxResults=1000`)) ?? [];
        out.push(...page);
        if (page.length < 1000) break;
      }
      return out;
    },
    projects: async (query = '') => (await request(route`/rest/api/3/project/search?maxResults=100&orderBy=name&query=${query}`)).values ?? [],
    setPlanFields,
    setProjectProperty: (projectId, key, value) => request(route`/rest/api/3/project/${projectId}/properties/${key}`, send('PUT', value)),
    canBrowseProject: async projectId => (await request(route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=BROWSE_PROJECTS`)).permissions?.BROWSE_PROJECTS?.havePermission === true,
    canAdmin: async projectId => (await request(route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS`)).permissions?.ADMINISTER_PROJECTS?.havePermission === true,
    /** Issue ids (strings) the caller may browse. */
    async canBrowse(ids) {
      const allowed = new Set();
      for (let i = 0; i < ids.length; i += 1000) {
        const res = await request(route`/rest/api/3/permissions/check`, send('POST', { projectPermissions: [{ permissions: ['BROWSE_PROJECTS'], issues: ids.slice(i, i + 1000).map(Number) }] }));
        for (const p of res.projectPermissions ?? []) for (const id of p.issues ?? []) allowed.add(String(id));
      }
      return allowed;
    }
  };
}

const store = {
  get: key => kvs.get(key),
  set: (key, value) => kvs.set(key, value),
  delete: key => kvs.delete(key),
  // Create-only write: false when another save already took this key. Short expiry so a failed save never blocks for long.
  claim: key => kvs.set(key, 1, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 60, unit: 'SECONDS' } }).then(() => true, async e => { if ((await kvs.get(key)) === undefined) throw e; return false; })
};

const jira = makeJira();
const appJira = makeJira(() => api.asApp());
const service = createService({ store, jira, appJira });
// This package is ESM, so the default import of the CommonJS @forge/resolver is the whole module, not the class.
const resolver = new (resolverModule.default ?? resolverModule)();
for (const name of service.names)
  resolver.define(name, ({ payload, context }) => {
    // The project comes from Forge's context, never from the browser (the portfolio and gadget read projects through getProjectsData).
    const projectId = context.extension?.project?.id;
    const app = name === 'sharePlanRoute' ? getAppContext() : null;
    return service.handle(name, { accountId: context.accountId, projectId, projectKey: context.extension?.project?.key, issueId: context.extension?.issue?.id,
      appId: app?.appAri.toString().split('/').at(-1), environmentId: app?.environmentAri.environmentId,
      canAdmin: () => jira.canAdmin(projectId), isSiteAdmin: () => jira.isSiteAdmin(), groups: () => jira.groups() }, payload);
  });

export const handler = resolver.getDefinitions();

// ---- background sync: Jira events mark a plan as changed; an hourly job republishes the schedules of plans that opted in ----
const appService = createService({ store, jira: appJira });

/** Trigger on issue and issue-link events. Cheap and idempotent: it only notes which project changed. */
export async function onJiraEvent(event) {
  try {
    let projectId = event.issue?.fields?.project?.id;
    const linked = event.issueLink?.sourceIssueId ?? event.issueLink?.destinationIssueId;
    if (!projectId && linked) projectId = (await appJira.search({ jql: 'id in (' + Number(linked) + ')', fields: ['project'], maxResults: 1 })).issues?.[0]?.fields?.project?.id;
    if (projectId) await appService.noteChange(String(projectId));
  } catch (e) { console.error('onJiraEvent', e); }
}

/** Scheduled trigger (hourly): plans changed in Jira, and every opted-in plan once a day, are rescheduled and published. */
export async function syncPlans() {
  try { return await appService.syncDue({ deadline: Date.now() + 240000 }); } catch (e) { console.error('syncPlans', e); return { error: true }; }
}

// ---- imports from tools Jira cannot reach: a script posts JSON to this web trigger (see ADMIN.md) ----
const digest = v => createHash('sha256').update(String(v)).digest();
/** Web trigger: POST { source, workItems, hours } with "Authorization: Bearer <PM_IMPORT_TOKEN>". Answers with an output key from manifest.yml. */
export async function importHook(req) {
  const token = process.env.PM_IMPORT_TOKEN, auth = [].concat(req.headers?.authorization ?? req.headers?.Authorization ?? [])[0] ?? '';
  if (!token) return { outputKey: 'off' };
  if (!timingSafeEqual(digest(String(auth).replace(/^Bearer\s+/i, '')), digest(token))) return { outputKey: 'wrong-token' };
  if (req.method !== 'POST') return { outputKey: 'not-post' };
  let payload;
  try { payload = JSON.parse(req.body); } catch { return { outputKey: 'bad-json' }; }
  const out = await appService.importFromHook(payload);
  console.log('importHook', JSON.stringify(out)); // the static answer can't carry counts or the reason, so they go to forge logs
  return { outputKey: out.error ? 'rejected' : 'imported' };
}

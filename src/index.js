// Forge entry point: wires the planner service to Forge storage and the Jira REST API, always as the signed-in user.
import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { createService, UserError } from './service.js';

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

/** Jira's own explanation of a refused request, e.g. a field missing from the edit screen. */
async function jiraMessage(res) {
  const body = await res.json().catch(() => null);
  const parts = [...(body?.errorMessages ?? []), ...Object.values(body?.errors ?? {})].filter(Boolean);
  return parts.length ? parts.join(' ') : 'Jira request failed (HTTP ' + res.status + ').';
}

const body = async res => { const text = await res.text(); return text ? JSON.parse(text) : null; };

function makeJira() {
  async function request(path, init = {}, { allow = [] } = {}) {
    for (let attempt = 1; ; attempt++) {
      const res = await api.asUser().requestJira(path, { headers: JSON_HEADERS, ...init });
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
    async editIssue(id, body) {
      // Silent edits need project admin rights; others edit with Jira's normal notifications.
      const quiet = await request(route`/rest/api/3/issue/${id}?notifyUsers=false`, send('PUT', body), { allow: [400, 403] });
      if (quiet.status === 403 || (quiet?.status === 400 && /notif/i.test(JSON.stringify(quiet.body)))) return request(route`/rest/api/3/issue/${id}`, send('PUT', body));
      if (quiet.status === 400) throw new UserError([...(quiet.body?.errorMessages ?? []), ...Object.values(quiet.body?.errors ?? {})].join(' ') || 'Jira refused the change.');
      return null;
    },
    async createIssues(issueUpdates) {
      // A bulk create where every issue fails comes back as 400 with the same error list.
      const res = await request(route`/rest/api/3/issue/bulk`, send('POST', { issueUpdates }), { allow: [400] });
      return res.status === 400 ? { issues: [], errors: res.body?.errors ?? [] } : res.body;
    },
    addLink: body => request(route`/rest/api/3/issueLink`, send('POST', body)),
    deleteLink: id => request(route`/rest/api/3/issueLink/${id}`, { method: 'DELETE' }),
    fields: () => request(route`/rest/api/3/field`),
    linkTypes: async () => (await request(route`/rest/api/3/issueLinkType`)).issueLinkTypes ?? [],
    issueTypes: projectId => request(route`/rest/api/3/issuetype/project?projectId=${projectId}`),
    isSiteAdmin: async () => (await request(route`/rest/api/3/mypermissions?permissions=ADMINISTER`)).permissions?.ADMINISTER?.havePermission === true,
    worklogs: async id => { const out = []; for (let at = 0; ; at += 1000) { const r = await request(route`/rest/api/3/issue/${id}/worklog?startAt=${at}&maxResults=1000`); out.push(...(r.worklogs ?? [])); if (at + 1000 >= (r.total ?? 0)) return out; } },
    users: query => request(route`/rest/api/3/user/search?query=${query}&maxResults=20`),
    projects: async (query = '') => (await request(route`/rest/api/3/project/search?maxResults=100&orderBy=name&query=${query}`)).values ?? [],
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
const service = createService({ store, jira });
const resolver = new Resolver();
for (const name of service.names)
  resolver.define(name, ({ payload, context }) => {
    // The project comes from Forge's context, never from the browser (the portfolio and gadget read projects through getProjectsData).
    const projectId = context.extension?.project?.id;
    return service.handle(name, { accountId: context.accountId, projectId, canAdmin: () => jira.canAdmin(projectId), isSiteAdmin: () => jira.isSiteAdmin() }, payload);
  });

export const handler = resolver.getDefinitions();

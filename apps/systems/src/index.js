// Forge entry point: wires the Delivery Hub Systems service to Forge storage, the Jira REST API and the web trigger.
import Resolver from '@forge/resolver';
import api, { route, assumeTrustedRoute, webTrigger } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { createService } from './service.js';
import { UserError } from './shared/validate.js';

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

async function request(as, path, init = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await as().requestJira(path, { headers: JSON_HEADERS, ...init });
    if (res.status === 429 && attempt < 3) {
      await new Promise(r => setTimeout(r, Math.min(Number(res.headers.get('Retry-After')) || 2, 10) * 1000));
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new UserError('Jira refused access (HTTP ' + res.status + ').');
    if (!res.ok) throw new UserError('Jira request failed (HTTP ' + res.status + ').');
    return res.status === 204 ? null : res.json();
  }
}
const asUser = (path, init) => request(() => api.asUser(), path, init);
const asApp = (path, init) => request(() => api.asApp(), path, init);

const jira = {
  names: async ids => {
    const out = {};
    for (let i = 0; i < ids.length; i += 90) {
      const res = await asUser(assumeTrustedRoute('/rest/api/3/user/bulk?maxResults=100&' + new URLSearchParams(ids.slice(i, i + 90).map(id => ['accountId', id]))));
      for (const u of res.values ?? []) out[u.accountId] = u.displayName;
    }
    return out;
  },
  // As the user: the panel shows only what the viewer may see of the ticket.
  issueField: async (key, field) => (await asUser(route`/rest/api/3/issue/${key}?fields=${field}`)).fields?.[field],
  fields: () => asUser(route`/rest/api/3/field`),
  // As the app: Jira lets only its admins read field contexts, and app managers check them too (their role is checked first).
  fieldOptions: async field => {
    const out = [];
    for (const ctx of (await asApp(route`/rest/api/3/field/${field}/context?maxResults=100`)).values ?? [])
      for (let start = 0; ; start += 100) {
        const page = await asApp(route`/rest/api/3/field/${field}/context/${ctx.id}/option?startAt=${start}&maxResults=100`);
        out.push(...(page.values ?? []).filter(o => !o.disabled && !o.optionId).map(o => o.value));
        if (page.isLast !== false) break;
      }
    return [...new Set(out)];
  },
  triggerUrl: () => webTrigger.getUrl('census-import')
};

const service = createService({ store: {
  get: key => kvs.get(key),
  set: (key, value) => kvs.set(key, value),
  list: async prefix => {
    const out = [];
    let cursor;
    do {
      let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany();
      out.push(...page.results.map(r => r.value));
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  },
  // Create-only write: false when another save already took this key. Short expiry so a failed save never blocks for long.
  claim: key => kvs.set(key, 1, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 60, unit: 'SECONDS' } }).then(() => true, async e => { if ((await kvs.get(key)) === undefined) throw e; return false; })
}, jira });

// Admin flag and group names per account, for a few minutes per warm container, so every click does not ask Jira twice.
const cache = new Map();
const cached = (key, fn) => {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = fn().catch(e => { cache.delete(key); throw e; });
  cache.set(key, { value, until: Date.now() + 3 * 60 * 1000 });
  return value;
};

const resolver = new Resolver();
for (const name of ['boot', 'system', 'previewImport', 'importReport', 'saveAttributes', 'archive', 'issue', 'getSettings', 'saveSettings', 'newToken', 'testProfile', 'jiraFields', 'fieldCheck', 'loadDemo', 'importReleases'])
  resolver.define(name, ({ payload, context }) => service.handle(name, {
    accountId: context.accountId,
    isAdmin: () => cached('admin:' + context.accountId, async () => (await asUser(route`/rest/api/3/mypermissions?permissions=ADMINISTER`)).permissions?.ADMINISTER?.havePermission === true),
    groups: () => cached('groups:' + context.accountId, async () => ((await asUser(route`/rest/api/3/myself?expand=groups`)).groups?.items ?? []).map(g => g.name)),
    // The ticket comes from Forge's context, never from the browser.
    issueKey: context.extension?.issue?.key
  }, payload));

export const handler = resolver.getDefinitions();

/** Web trigger: the reporting tool posts its CSV here after each run; with ?releases=1 a release list from JFrog. */
export async function importHook(req) {
  const first = v => (Array.isArray(v) ? v[0] : v) ?? '';
  const auth = first(req.headers?.authorization ?? req.headers?.Authorization);
  if (req.method !== 'POST') return { outputKey: 'method' };
  const token = auth.replace(/^Bearer\s+/i, ''), csv = req.body ?? '';
  const r = first(req.queryParameters?.releases)
    ? await service.webReleases({ token, csv })
    : await service.webImport({ token, system: first(req.queryParameters?.system), profile: first(req.queryParameters?.profile), csv });
  // The replies are fixed in manifest.yml; the details stay in the imports log.
  return { outputKey: { 200: 'ok', 400: 'refused', 401: 'unauthorized', 409: 'busy' }[r.status] ?? 'failed' };
}

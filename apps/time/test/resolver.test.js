import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Fakes for the Forge modules the resolver uses: an in-memory worklog store and a scripted Jira.
const store = new Map();
let jiraRoutes; // { 'METHOD /path-prefix': (body, who) => [status, json] }
const calls = [];

const respond = (who) => ({
  requestJira: async (path, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${who} ${method} ${path}`);
    const match = Object.keys(jiraRoutes).find((k) => `${method} ${path}`.startsWith(k));
    const [status, json] = match ? jiraRoutes[match](init.body && JSON.parse(init.body), who) : [404, {}];
    return { ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) };
  },
});

const query = (rows) => {
  const q = { index: () => q, where: () => q, limit: () => q, cursor: () => q, getMany: async () => ({ results: rows() }) };
  return q;
};

mock.module('@forge/api', {
  defaultExport: { asUser: () => respond('user'), asApp: () => respond('app') },
  namedExports: { route: (s, ...v) => s.reduce((out, str, i) => out + str + (i < v.length ? v[i] : ''), '') },
});
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { between: () => ({}) },
    kvs: {
      entity: () => ({
        set: async (k, v) => store.set(k, v),
        get: async (k) => store.get(k),
        delete: async (k) => store.delete(k),
        query: () => query(() => [...store].map(([key, value]) => ({ key, value }))),
      }),
    },
  },
});
mock.module('@forge/resolver', {
  defaultExport: class {
    defs = {};
    define(name, fn) { this.defs[name] = fn; }
    getDefinitions() { return this.defs; }
  },
});

const { handler } = await import('../src/resolvers/index.js');
const run = (name, payload) => handler[name]({ payload, context: { accountId: 'me' } });
const log = (issueId, extra = {}) => ({
  issueId, fieldId: 'customfield_1', authorAccountId: 'me', started: '2026-11-10', timeSpentSeconds: 3600, chargedSeconds: 3600, comment: '', ...extra,
});
const issue = (id, project) => ({ id, key: `${project}-${id}`, fields: { summary: `S${id}`, project: { key: project, name: project } } });

beforeEach(() => {
  store.clear();
  calls.length = 0;
  jiraRoutes = {
    'GET /rest/api/3/mypermissions': () => [200, { permissions: { WORK_ON_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: true } } }],
    'GET /rest/api/3/field': () => [200, [{ id: 'customfield_1', name: 'Dev Time' }]],
    'GET /rest/api/3/user/bulk': () => [200, { values: [{ accountId: 'me', displayName: 'Me' }] }],
    'GET /rest/api/3/app/field/': () => [200, { values: [] }],
    'GET /rest/api/3/issue/': () => [200, { fields: { customfield_1: { originalEstimateSeconds: 7200, remainingEstimateSeconds: 3600 } } }],
    'PUT /rest/api/3/app/field/': () => [204, null],
    'POST /rest/api/3/issue/1/worklog': () => [201, { id: 900 }],
    'PUT /rest/api/3/issue/1/worklog/': () => [200, {}],
    'DELETE /rest/api/3/issue/1/worklog/': () => [204, null],
  };
});

test('report: drops worklogs on deleted or hidden issues and outside the chosen projects', async () => {
  store.set('a', log('1'));
  store.set('b', log('2')); // deleted, or the user may not see it
  store.set('c', log('3'));
  jiraRoutes['POST /rest/api/3/issue/bulkfetch'] = (body, who) => {
    assert.equal(who, 'user'); // must run as the user, or the visibility filter means nothing
    assert.deepEqual(body.issueIdsOrKeys, ['1', '2', '3']);
    return [200, { issues: [issue('1', 'AB'), issue('3', 'CD')], issueErrors: [{ issueIdsOrKeys: ['2'] }] }];
  };

  const all = await run('getReport', { from: '2026-11-01', to: '2026-11-30', projectKeys: [] });
  assert.deepEqual(all.worklogs.map((w) => w.issueKey), ['AB-1', 'CD-3']);

  const onlyAb = await run('getReport', { from: '2026-11-01', to: '2026-11-30', projectKeys: ['AB'] });
  assert.deepEqual(onlyAb.worklogs.map((w) => [w.issueKey, w.fieldName, w.userName]), [['AB-1', 'Dev Time', 'Me']]);
});

test('getReport: refuses ranges over three months', async () => {
  assert.match((await run('getReport', { from: '2026-01-01', to: '2026-06-30', projectKeys: [] })).error, /three months/);
  assert.equal((await run('getReport', { from: '2026-09-01', to: '2026-11-30', projectKeys: [] })).error, undefined);
});

test('logWork: a failed field update removes the stored worklog so a retry does not bill twice', async () => {
  jiraRoutes['PUT /rest/api/3/app/field/'] = () => [500, { error: 'boom' }];
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 3600, started: '2026-11-27' });
  assert.ok(res.error);
  assert.equal(store.size, 0);
  assert.ok(calls.includes('user DELETE /rest/api/3/issue/1/worklog/900?adjustEstimate=leave&notifyUsers=false')); // and its copy in Jira
});

test('logWork: needs "Work on issues" and stores nothing without it', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { WORK_ON_ISSUES: { havePermission: false } } }];
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 0, started: '2026-11-27' });
  assert.match(res.error, /Work on issues/);
  assert.equal(store.size, 0);
});

test('setEstimate: null clears an estimate, undefined keeps it', async () => {
  let sent;
  jiraRoutes['PUT /rest/api/3/app/field/'] = (body) => { sent = body.updates[0].value; return [204, null]; };

  await run('setEstimate', { issueId: '1', fieldId: 'customfield_1', originalEstimateSeconds: null, remainingEstimateSeconds: null });
  assert.equal(sent.originalEstimateSeconds, undefined);
  assert.equal(sent.remainingEstimateSeconds, undefined);
  assert.equal(sent.text, 'spent 0m · charged 0m');

  await run('setEstimate', { issueId: '1', fieldId: 'customfield_1' });
  assert.equal(sent.originalEstimateSeconds, 7200);
  assert.equal(sent.remainingEstimateSeconds, 3600);
});

test('logWork: copies worked time into Jira\'s own work log as the user, leaving Jira\'s estimate alone', async () => {
  let sent;
  jiraRoutes['POST /rest/api/3/issue/1/worklog'] = (body, who) => { sent = { body, who }; return [201, { id: 900 }]; };
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 7200, chargedSeconds: 3600, started: '2026-11-27', comment: 'fix' });
  assert.equal(res.error, undefined);
  assert.equal(sent.who, 'user'); // the author is the person, not the app
  assert.equal(sent.body.timeSpentSeconds, 7200);
  assert.equal(sent.body.started, '2026-11-27T12:00:00.000+0000');
  assert.ok(calls.includes('user POST /rest/api/3/issue/1/worklog?adjustEstimate=leave&notifyUsers=false'));
  assert.equal([...store.values()][0].jiraWorklogId, '900');
});

test('logWork: copies charged time when the field says so, and nothing under a minute', async () => {
  let sent;
  jiraRoutes['GET /rest/api/3/app/field/'] = () => [200, { values: [{ configuration: { copyToJira: 'charged' } }] }];
  jiraRoutes['POST /rest/api/3/issue/1/worklog'] = (body) => { sent = body; return [201, { id: 901 }]; };
  await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 7200, chargedSeconds: 3600, started: '2026-11-27' });
  assert.equal(sent.timeSpentSeconds, 3600);
  sent = undefined;
  store.clear();
  await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 7200, chargedSeconds: 0, started: '2026-11-27' });
  assert.equal(sent, undefined);
  assert.equal([...store.values()][0].jiraWorklogId, '');
});

test('logWork: saves nothing when Jira refuses the copy', async () => {
  jiraRoutes['POST /rest/api/3/issue/1/worklog'] = () => [400, { errorMessages: ['Time tracking is disabled'] }];
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 3600, started: '2026-11-27' });
  assert.match(res.error, /nothing was saved/);
  assert.equal(store.size, 0);
});

test('updateWorklog and deleteWorklog keep the copy in step; older worklogs get no copy', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { EDIT_OWN_WORKLOGS: { havePermission: true }, DELETE_OWN_WORKLOGS: { havePermission: true } } }];
  store.set('new', log('1', { jiraWorklogId: '900' }));
  store.set('old', log('1'));
  const edit = (id) => run('updateWorklog', { id, started: '2026-11-11', timeSpentSeconds: 1800, chargedSeconds: 0 });
  assert.equal((await edit('new')).error, undefined);
  assert.ok(calls.includes('user PUT /rest/api/3/issue/1/worklog/900?adjustEstimate=leave&notifyUsers=false'));
  calls.length = 0;
  await edit('old');
  assert.ok(!calls.some((c) => c.includes('/worklog')));
  assert.equal(store.get('old').jiraWorklogId, undefined);
  // Deleted in Jira by hand: the edit adds it again.
  jiraRoutes['PUT /rest/api/3/issue/1/worklog/'] = () => [404, {}];
  jiraRoutes['POST /rest/api/3/issue/1/worklog'] = () => [201, { id: 902 }];
  await edit('new');
  assert.equal(store.get('new').jiraWorklogId, '902');
  await run('deleteWorklog', { id: 'new' });
  assert.ok(calls.includes('user DELETE /rest/api/3/issue/1/worklog/902?adjustEstimate=leave&notifyUsers=false'));
  assert.equal(store.has('new'), false);
});

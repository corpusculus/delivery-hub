import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Fakes for the Forge modules the resolver uses: an in-memory worklog store and a scripted Jira.
const store = new Map();
const appStore = new Map(); // plain kvs.get / kvs.set keys
let jiraRoutes; // { 'METHOD /path-prefix': (body, who, path) => [status, json] }
const calls = [];

const respond = (who) => ({
  requestJira: async (path, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${who} ${method} ${path}`);
    const match = Object.keys(jiraRoutes).find((k) => `${method} ${path}`.startsWith(k));
    const [status, json] = match ? jiraRoutes[match](init.body && JSON.parse(init.body), who, path) : [404, {}];
    return { ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) };
  },
});

// Pages like kvs: limit(n) rows per getMany, nextCursor (here the offset) while rows are left.
const query = (rows, offset = 0, size = { n: 100 }) => {
  const q = {
    index: () => q,
    where: () => q,
    limit: (n) => { size.n = n; return q; },
    cursor: (c) => query(rows, Number(c), size),
    getMany: async () => {
      const all = rows();
      const end = offset + size.n;
      return { results: all.slice(offset, end), nextCursor: end < all.length ? String(end) : undefined };
    },
  };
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
      get: async (k) => appStore.get(k),
      set: async (k, v) => appStore.set(k, v),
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
const run = (name, payload, accountId = 'me') => handler[name]({ payload, context: { accountId } });
const log = (issueId, extra = {}) => ({
  issueId, fieldId: 'customfield_1', authorAccountId: 'me', started: '2026-11-10', timeSpentSeconds: 3600, chargedSeconds: 3600, comment: '', ...extra,
});
const issue = (id, project) => ({ id, key: `${project}-${id}`, fields: { summary: `S${id}`, project: { key: project, name: project } } });

beforeEach(() => {
  store.clear();
  appStore.clear();
  calls.length = 0;
  jiraRoutes = {
    'GET /rest/api/3/mypermissions': () => [200, { permissions: { WORK_ON_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: true } } }],
    'GET /rest/api/3/field': () => [200, [{ id: 'customfield_1', name: 'Dev Time' }]],
    'GET /rest/api/3/user/bulk': () => [200, { values: [{ accountId: 'me', displayName: 'Me' }] }],
    'GET /rest/api/3/app/field/': () => [200, { values: [] }],
    'GET /rest/api/3/issue/': () => [200, { fields: { customfield_1: { originalEstimateSeconds: 7200, remainingEstimateSeconds: 3600 } } }],
    'PUT /rest/api/3/app/field/': () => [204, null],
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

test('getReport: a long range comes in parts, each with the cursor to the next', async () => {
  for (let i = 0; i < 5001; i++) store.set(`w${i}`, log('1'));
  jiraRoutes['POST /rest/api/3/issue/bulkfetch'] = () => [200, { issues: [issue('1', 'AB')] }];
  const first = await run('getReport', { from: '2026-11-01', to: '2026-11-30', projectKeys: [] });
  assert.equal(first.worklogs.length, 5000);
  assert.ok(first.nextCursor);
  const rest = await run('getReport', { from: '2026-11-01', to: '2026-11-30', projectKeys: [], cursor: first.nextCursor });
  assert.equal(rest.worklogs.length, 1);
  assert.equal(rest.nextCursor, undefined);
  assert.ok((await run('getReport', { from: '2026-11-01', to: '2026-11-30', projectKeys: [], cursor: 42 })).error);
});

test('dates must exist: no month 13, no 30 February', async () => {
  assert.match((await run('getReport', { from: '2026-11-01', to: '2026-13-01', projectKeys: [] })).error, /real day/);
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 0, started: '2026-02-30' });
  assert.match(res.error, /real day/);
  assert.equal(store.size, 0);
  assert.equal((await run('getReport', { from: '2024-02-29', to: '2024-03-01', projectKeys: [] })).error, undefined); // leap day is fine
});

test('log, edit and delete write the new spent, remaining and charged totals to the field', async () => {
  let sent;
  jiraRoutes['PUT /rest/api/3/app/field/'] = (body) => { sent = body.updates[0].value; return [204, null]; };
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: {
    WORK_ON_ISSUES: { havePermission: true }, EDIT_OWN_WORKLOGS: { havePermission: true }, DELETE_OWN_WORKLOGS: { havePermission: true },
  } }];
  // The issue starts with 2h estimated and 1h remaining (see beforeEach); the field mock does not keep what was written.
  await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 1800, chargedSeconds: 900, started: '2026-11-27' });
  assert.deepEqual(sent, { originalEstimateSeconds: 7200, timeSpentSeconds: 1800, remainingEstimateSeconds: 1800, chargedSeconds: 900, text: sent.text });

  const [key] = store.keys();
  await run('updateWorklog', { id: key, timeSpentSeconds: 2700, chargedSeconds: 2700, started: '2026-11-27' });
  assert.deepEqual(sent, { originalEstimateSeconds: 7200, timeSpentSeconds: 2700, remainingEstimateSeconds: 2700, chargedSeconds: 2700, text: sent.text });

  store.set('other', log('1', { timeSpentSeconds: 600, chargedSeconds: 300 }));
  await run('deleteWorklog', { id: key });
  assert.deepEqual(sent, { originalEstimateSeconds: 7200, timeSpentSeconds: 600, remainingEstimateSeconds: 6300, chargedSeconds: 300, text: sent.text });
  assert.equal(sent.text, 'est 2h · spent 10m · rem 1h 45m · charged 5m');
});

test('edit/delete own worklogs only: another user\'s worklog is refused and left alone', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: {
    EDIT_OWN_WORKLOGS: { havePermission: true }, DELETE_OWN_WORKLOGS: { havePermission: true },
  } }];
  store.set('a', log('1')); // logged by 'me'
  assert.match((await run('updateWorklog', { id: 'a', timeSpentSeconds: 60, chargedSeconds: 60, started: '2026-11-27' }, 'other')).error, /not allowed to edit/);
  assert.match((await run('deleteWorklog', { id: 'a' }, 'other')).error, /not allowed to delete/);
  assert.deepEqual(store.get('a'), log('1'));
  assert.ok(!calls.some((c) => c.startsWith('app PUT')));
});

test('logWork: a failed field update removes the stored worklog so a retry does not bill twice', async () => {
  jiraRoutes['PUT /rest/api/3/app/field/'] = () => [500, { error: 'boom' }];
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 3600, started: '2026-11-27' });
  assert.ok(res.error);
  assert.equal(store.size, 0);
});

test('updateWorklog: a failed field update restores the old worklog so a retry changes remaining again', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { EDIT_OWN_WORKLOGS: { havePermission: true } } }];
  jiraRoutes['PUT /rest/api/3/app/field/'] = () => [500, { error: 'boom' }];
  store.set('a', log('1'));
  const res = await run('updateWorklog', { id: 'a', timeSpentSeconds: 7200, chargedSeconds: 7200, started: '2026-11-27' });
  assert.ok(res.error);
  assert.deepEqual(store.get('a'), log('1'));
});

test('deleteWorklog: a failed field update puts the worklog back', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { DELETE_OWN_WORKLOGS: { havePermission: true } } }];
  jiraRoutes['PUT /rest/api/3/app/field/'] = () => [500, { error: 'boom' }];
  store.set('a', log('1'));
  const res = await run('deleteWorklog', { id: 'a' });
  assert.ok(res.error);
  assert.deepEqual(store.get('a'), log('1'));
});

test('logWork: needs "Work on issues" and stores nothing without it', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { WORK_ON_ISSUES: { havePermission: false } } }];
  const res = await run('logWork', { issueId: '1', fieldId: 'customfield_1', timeSpentSeconds: 3600, chargedSeconds: 0, started: '2026-11-27' });
  assert.match(res.error, /Work on issues/);
  assert.equal(store.size, 0);
});

test('getIssueTime: needs "Browse projects" and returns no worklogs without it', async () => {
  store.set('a', log('1'));
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { BROWSE_PROJECTS: { havePermission: false } } }];
  const res = await run('getIssueTime', { issueId: '1' });
  assert.deepEqual(res, { error: 'You cannot see this issue.' });
});

test('setEstimate: needs "Edit issues" and writes nothing without it', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = () => [200, { permissions: { EDIT_ISSUES: { havePermission: false } } }];
  const res = await run('setEstimate', { issueId: '1', fieldId: 'customfield_1', originalEstimateSeconds: 60, remainingEstimateSeconds: 60 });
  assert.deepEqual(res, { error: 'You need the "Edit issues" permission to change the estimate.' });
  assert.ok(!calls.some((c) => c.includes(' PUT ')));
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

test('setEstimate: a first original estimate with remaining left out also sets remaining', async () => {
  let sent;
  jiraRoutes['GET /rest/api/3/issue/'] = () => [200, { fields: {} }]; // no estimate yet
  jiraRoutes['PUT /rest/api/3/app/field/'] = (body) => { sent = body.updates[0].value; return [204, null]; };

  await run('setEstimate', { issueId: '1', fieldId: 'customfield_1', originalEstimateSeconds: 7200 });
  assert.equal(sent.originalEstimateSeconds, 7200);
  assert.equal(sent.remainingEstimateSeconds, 7200);
});

// --- app managers ---
const adminRoute = (isAdmin) => () => [200, { permissions: { ADMINISTER: { havePermission: isAdmin } } }];
const myGroups = (...names) => () => [200, { groups: { items: names.map((name) => ({ name })) } }];
const goodCfg = { hoursPerDay: 7.5, daysPerWeek: 5 };
const saveCfg = (accountId, configuration = goodCfg) =>
  run('saveFieldConfig', { fieldId: 'customfield_1', configId: '10100', configuration }, accountId);

test('settings: a Jira admin may change them with no managers listed, anyone else may not', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(false);
  assert.deepEqual(await run('getSettings', {}), { allowed: false });
  assert.match((await saveCfg('me')).error, /Jira admins and app managers/);
  assert.ok(!calls.some((c) => c.startsWith('app PUT')));

  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(true);
  assert.equal((await saveCfg('me')).error, undefined);
});

test('settings: a manager listed by account id gets in and writes the context configuration asApp', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(false);
  appStore.set('app-managers', { accountIds: ['mgr'], groups: [] });
  let sent;
  jiraRoutes['PUT /rest/api/3/app/field/'] = (body, who, path) => {
    assert.equal(who, 'app');
    assert.equal(path, '/rest/api/3/app/field/customfield_1/context/configuration');
    sent = body;
    return [204, null];
  };
  assert.equal((await saveCfg('mgr')).error, undefined);
  assert.deepEqual(sent, { configurations: [{ id: '10100', configuration: goodCfg }] });
  assert.match((await saveCfg('someone-else')).error, /app managers/);
});

test('settings: a manager by group gets in, someone in other groups does not', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(false);
  appStore.set('app-managers', { accountIds: [], groups: ['time-admins'] });
  jiraRoutes['GET /rest/api/3/myself'] = myGroups('jira-users', 'time-admins');
  assert.equal((await saveCfg('me')).error, undefined);
  jiraRoutes['GET /rest/api/3/myself'] = myGroups('jira-users');
  assert.match((await saveCfg('me')).error, /app managers/);
});

test('settings: lists only this app\'s fields, with each context and its configuration', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(true);
  jiraRoutes['GET /rest/api/3/field'] = (body, who, path) => {
    if (path === '/rest/api/3/field') {
      return [200, [
        { id: 'customfield_1', name: 'Dev Time', schema: { custom: 'ari:cloud:ecosystem::extension/app/env/static/time-tracking-charged' } },
        { id: 'customfield_2', name: 'Story points', schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } },
      ]];
    }
    return [200, { values: [{ id: '20', name: 'Default context' }] }]; // the field's contexts
  };
  jiraRoutes['GET /rest/api/3/app/field/'] = () => [200, { values: [{ id: '10100', fieldContextId: '20', configuration: { hoursPerDay: 6 } }] }];
  const res = await run('getSettings', {});
  assert.deepEqual(res.fields, [{
    id: 'customfield_1', name: 'Dev Time', contexts: [{ id: '10100', name: 'Default context', cfg: { hoursPerDay: 6, daysPerWeek: 5 } }],
  }]);
  assert.deepEqual(res.managers, { accountIds: [], groups: [] });
});

test('settings: a field the app may not read (another install of the app) is skipped, the rest still shows', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(true);
  const type = (env) => ({ custom: `ari:cloud:ecosystem::extension/app/${env}/static/time-tracking-charged` });
  jiraRoutes['GET /rest/api/3/field'] = (body, who, path) => (path === '/rest/api/3/field'
    ? [200, [{ id: 'customfield_1', name: 'Dev Time', schema: type('prod') }, { id: 'customfield_9', name: 'Dev Time (dev)', schema: type('dev') }]]
    : [200, { values: [] }]);
  jiraRoutes['GET /rest/api/3/app/field/'] = (body, who, path) => (path.includes('customfield_9')
    ? [403, { errorMessages: ['not your field'] }]
    : [200, { values: [{ id: '10100', fieldContextId: '20', configuration: {} }] }]);
  const res = await run('getSettings', {});
  assert.equal(res.allowed, true);
  assert.deepEqual(res.fields.map((f) => f.id), ['customfield_1']);
});

test('saveManagers: a manager may edit the managers list, including removing themselves', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(false);
  appStore.set('app-managers', { accountIds: ['mgr'], groups: [] });
  const res = await run('saveManagers', { accountIds: ['other', 'other'], groups: ['time-admins'] }, 'mgr');
  assert.deepEqual(res.managers, { accountIds: ['other'], groups: ['time-admins'] });
  assert.deepEqual(appStore.get('app-managers'), res.managers);
  // Now no longer listed, so the next change is refused.
  jiraRoutes['GET /rest/api/3/myself'] = myGroups('jira-users');
  assert.match((await run('saveManagers', { accountIds: ['mgr'], groups: [] }, 'mgr')).error, /app managers/);
  assert.deepEqual(appStore.get('app-managers'), res.managers);
});

test('settings: bad input is rejected and nothing is written', async () => {
  jiraRoutes['GET /rest/api/3/mypermissions'] = adminRoute(true);
  const bad = [
    { accountIds: 'mgr', groups: [] },
    { accountIds: [42], groups: [] },
    { accountIds: ['a b'], groups: [] },
    { accountIds: Array.from({ length: 51 }, (_, i) => `u${i}`), groups: [] },
    { accountIds: [], groups: [''] },
    { accountIds: [], groups: [' padded'] },
    { accountIds: [], groups: ['x'.repeat(256)] },
    { accountIds: [], groups: ['two\nlines'] },
    { accountIds: [] },
  ];
  for (const payload of bad) assert.ok((await run('saveManagers', payload)).error, JSON.stringify(payload));
  assert.equal(appStore.size, 0);

  for (const configuration of [{ hoursPerDay: 0, daysPerWeek: 5 }, { hoursPerDay: 8, daysPerWeek: 8 }, { hoursPerDay: '8', daysPerWeek: 5 }, { hoursPerDay: 8 }, null]) {
    assert.ok((await saveCfg('me', configuration)).error, JSON.stringify(configuration));
  }
  assert.ok((await run('saveFieldConfig', { fieldId: '../x', configId: '1', configuration: goodCfg })).error);
  assert.ok(!calls.some((c) => c.startsWith('app PUT')));
});

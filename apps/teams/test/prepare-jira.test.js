// scripts/prepare-jira.mjs against a fake Jira: what it reports, and what --fix changes.
import { it, expect, vi, afterEach } from 'vitest';
import { main, permissionReport } from '../scripts/prepare-jira.mjs';

const env = { JIRA_CLOUD_URL: 'https://x.atlassian.net', JIRA_CLOUD_EMAIL: 'a@b.c', JIRA_CLOUD_TOKEN: 't' };
const grant = (permission, holder) => ({ permission, holder });
const role = name => ({ type: 'projectRole', parameter: '1', projectRole: { name } });

function fakeJira({ timeTracking = true, teamDate = false, grants }) {
  const posted = [], screenFields = { 1: [{ id: 'summary' }, { id: 'duedate' }] };
  const routes = {
    'GET /myself': () => ({ displayName: 'Admin' }),
    'GET /mypermissions': () => ({ permissions: { ADMINISTER: { havePermission: true } } }),
    'GET /configuration/timetracking': () => (timeTracking ? { key: 'JIRA' } : null),
    'GET /configuration/timetracking/list': () => [{ key: 'JIRA' }],
    'PUT /configuration/timetracking': () => { timeTracking = true; return null; },
    'GET /field': () => (teamDate ? [{ id: 'customfield_1', name: 'Team date', custom: true, schema: { custom: 'x:datepicker' } }] : []),
    'POST /field': () => { teamDate = true; return { id: 'customfield_1' }; },
    'GET /project/ABC': () => ({ id: '10', name: 'Alpha', style: 'classic' }),
    'GET /issuetypescreenscheme/project': () => ({ values: [{ issueTypeScreenScheme: { id: '5' } }] }),
    'GET /issuetypescreenscheme/mapping': () => ({ values: [{ screenSchemeId: '7' }] }),
    'GET /screenscheme': () => ({ values: [{ screens: { default: 1 } }] }),
    'GET /screens': () => ({ values: [{ id: 1, name: 'ABC screen' }] }),
    'GET /screens/1/tabs': () => [{ id: 9 }],
    'GET /screens/1/tabs/9/fields': () => screenFields[1],
    'POST /screens/1/tabs/9/fields': body => { screenFields[1].push({ id: body.fieldId }); return {}; },
    'GET /project/ABC/permissionscheme': () => ({ id: 3, name: 'Default' }),
    'GET /permissionscheme/3/permission': () => ({ permissions: grants }),
    'GET /project/ABC/statuses': () => [{ statuses: [{ name: 'To Do' }, { name: 'Done' }] }]
  };
  vi.stubGlobal('fetch', async (url, { method, body }) => {
    const path = new URL(url).pathname.replace('/rest/api/3', ''), route = routes[method + ' ' + path];
    if (!route) return { ok: false, status: 404, text: async () => path };
    if (method !== 'GET') posted.push(method + ' ' + path);
    const out = route(body && JSON.parse(body));
    return { ok: true, status: out == null ? 204 : 200, json: async () => out };
  });
  return { posted, screenFields };
}
afterEach(() => vi.unstubAllGlobals());

const allGrants = ['BROWSE_PROJECTS', 'WORK_ON_ISSUES', 'EDIT_ISSUES', 'ASSIGN_ISSUES', 'TRANSITION_ISSUES', 'ADD_COMMENTS'].map(p => grant(p, role('Developers')));

it('checks without changing anything, then --fix turns on time tracking, creates Team date and puts the missing fields on the screen', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const jira = fakeJira({ timeTracking: false, grants: [...allGrants, grant('BROWSE_PROJECTS', role('atlassian-addons-project-access'))] });
  expect(await main(['abc'], env)).toBe(1);
  expect(jira.posted).toEqual([]);
  expect(await main(['ABC', '--fix'], env)).toBe(0);
  expect(jira.posted).toEqual(['PUT /configuration/timetracking', 'POST /field', 'POST /screens/1/tabs/9/fields', 'POST /screens/1/tabs/9/fields']);
  expect(jira.screenFields[1].map(f => f.id)).toEqual(['summary', 'duedate', 'timetracking', 'customfield_1']);
  expect(await main(['ABC'], env)).toBe(0);
});

it('reports who holds each permission, the ones nobody holds, and whether the app can read the project', () => {
  const r = permissionReport([grant('BROWSE_PROJECTS', { type: 'applicationRole' }), grant('WORK_ON_ISSUES', { type: 'group', parameter: 'devs' })]);
  expect(r.holders.BROWSE_PROJECTS).toEqual(['every logged-in user']);
  expect(r.holders.WORK_ON_ISSUES).toEqual(['group devs']);
  expect(r.holders.EDIT_ISSUES).toEqual([]);
  expect(r.appCanRead).toBe(false); // the app is not a licensed user: it needs its project role
  expect(permissionReport([grant('BROWSE_PROJECTS', role('atlassian-addons-project-access'))]).appCanRead).toBe(true);
});

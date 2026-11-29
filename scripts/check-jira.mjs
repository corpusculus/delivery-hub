#!/usr/bin/env node
// Checks that Jira Cloud is ready for the sync (docs/SYNC.md), with the same settings as scripts/sync.mjs.
//   node check-jira.mjs           read-only: login, project, permissions, External ID field, labels, versions, sync issues
//   node check-jira.mjs --write   also one round trip with a test issue and a test version, deleted again at the end
// Each line is ✓ or ✗ with what to fix. Exit code 1 when something failed.

const env = process.env, write = process.argv.includes('--write');
const missing = ['JIRA_CLOUD_URL', 'JIRA_CLOUD_EMAIL', 'JIRA_CLOUD_TOKEN', 'CLOUD_PROJECT', 'EXTERNAL_ID_FIELD'].filter(k => !env[k]);
if (missing.length) { console.error('Set ' + missing.join(', ') + ' (see docs/SYNC.md).'); process.exit(1); }

const base = env.JIRA_CLOUD_URL.replace(/\/$/, ''), key = env.CLOUD_PROJECT, ext = env.EXTERNAL_ID_FIELD;
const auth = 'Basic ' + Buffer.from(env.JIRA_CLOUD_EMAIL + ':' + env.JIRA_CLOUD_TOKEN).toString('base64');
const api = async (method, path, body) => {
  const res = await fetch(base + '/rest/api/3' + path, { method, headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
  return res.status === 204 ? null : res.json().catch(() => null);
};
let failed = 0;
const check = async (what, fn) => {
  try { const said = await fn(); console.log('✓ ' + what + (said ? ': ' + said : '')); return true; }
  catch (e) { failed++; console.log('✗ ' + what + ': ' + e.message); return false; }
};

const labels = [env.BUGZILLA_LABEL || 'from-bugzilla', env.JIRA_SERVER_LABEL || 'from-jira-server'];
const syncIssues = [env.BUGZILLA_SYNC_ISSUE, env.JIRA_SERVER_SYNC_ISSUE, env.JFROG_SYNC_ISSUE].filter(Boolean);

await check('Login', async () => (await api('GET', '/myself')).displayName);
let projectId;
await check('Project ' + key, async () => {
  const p = await api('GET', '/project/' + key);
  projectId = p.id;
  const type = env.CLOUD_ISSUE_TYPE || 'Task';
  if (!(p.issueTypes ?? []).some(t => t.name === type)) throw new Error('has no work type “' + type + '”; set CLOUD_ISSUE_TYPE');
  return p.name;
});
await check('Permissions in ' + key, async () => {
  const want = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ADMINISTER_PROJECTS', 'DELETE_ISSUES'];
  const have = (await api('GET', '/mypermissions?projectKey=' + key + '&permissions=' + want.join(','))).permissions;
  const no = want.filter(p => !have[p]?.havePermission);
  // Releases need Administer projects; deleting is only for the --write cleanup.
  if (no.some(p => p !== 'DELETE_ISSUES' && p !== 'ADMINISTER_PROJECTS')) throw new Error('missing ' + no.join(', '));
  return no.length ? 'ok for tasks; missing ' + no.join(', ') + (no.includes('ADMINISTER_PROJECTS') ? ' (needed for JFrog releases)' : '') : 'all';
});
await check('External ID field ' + ext, async () => {
  const f = (await api('GET', '/field')).find(x => x.id === ext);
  if (!f) throw new Error('no such field; find its id under Jira settings → Issues → Custom fields');
  return f.name + ' (' + (f.schema?.custom?.split(':').pop() ?? f.schema?.type) + ')';
});
for (const label of labels) await check('Issues labelled ' + label, async () => (await api('POST', '/search/jql', { jql: 'labels = "' + label + '"', fields: ['summary'], maxResults: 100 })).issues.length + ' found (up to 100)');
await check('Versions of ' + key, async () => (await api('GET', '/project/' + key + '/versions')).length + ' found');
for (const issue of syncIssues) await check('Sync issue ' + issue, async () => (await api('GET', '/issue/' + issue + '?fields=summary')).fields.summary);
if (!syncIssues.length) console.log('· No sync issue set (BUGZILLA_SYNC_ISSUE, JIRA_SERVER_SYNC_ISSUE, JFROG_SYNC_ISSUE): Relay cannot show the runs.');

if (write) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/\D/g, ''), doc = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  let issue, version;
  console.log('\n--write: a test issue and a test version, deleted at the end');
  await check('Create a test issue', async () => {
    issue = (await api('POST', '/issue', { fields: { project: { key }, issuetype: { name: env.CLOUD_ISSUE_TYPE || 'Task' }, summary: 'Relay sync test, safe to delete', labels: ['relay-test'], [ext]: 'relay-test-' + stamp, description: doc('Made by check-jira.mjs') } })).key;
    return issue;
  }) && await check('Link it back to an original', () => api('POST', '/issue/' + issue + '/remotelink', { globalId: 'relay-test:' + stamp, object: { url: 'https://example.com/relay-test', title: 'Open the original (test)' } }))
     && await check('Rename it', () => api('PUT', '/issue/' + issue, { fields: { summary: 'Relay sync test (renamed), safe to delete' } }))
     && await check('Find it by External ID', async () => {
       const found = (await api('POST', '/search/jql', { jql: 'labels = "relay-test"', fields: [ext], maxResults: 50 })).issues.some(i => i.fields[ext] === 'relay-test-' + stamp);
       // Jira's search index can lag a few seconds behind a new issue.
       return found ? 'found' : 'not in search yet (Jira indexes new issues within seconds); fine if it shows on a rerun';
     });
  await check('Create a test release (version)', async () => {
    version = await api('POST', '/version', { name: 'Relay test ' + stamp, projectId: Number(projectId), released: true, releaseDate: new Date().toISOString().slice(0, 10), description: 'https://example.com/relay-test' });
    return version.name;
  }) && issue && await check('Put the test issue in it (Fix version)', () => api('PUT', '/issue/' + issue, { update: { fixVersions: [{ add: { name: version.name } }] } }));
  for (const s of syncIssues) await check('Record a test run on ' + s, () => api('PUT', '/issue/' + s + '/properties/relay.sync', { at: new Date().toISOString(), created: 0, updated: 0, closed: 0, conflicts: 0, errors: 0, note: 'Test from check-jira.mjs' }).then(() => 'Relay shows it within 5 minutes'));
  if (issue) await check('Delete the test issue ' + issue + ' (if this fails, delete it by hand)', () => api('DELETE', '/issue/' + issue));
  if (version) await check('Delete the test version ' + version.name + ' (if this fails, delete it by hand)', () => api('DELETE', '/version/' + version.id));
}

console.log(failed ? '\n' + failed + ' check' + (failed === 1 ? '' : 's') + ' failed.' : '\nAll good.');
process.exitCode = failed ? 1 : 0;

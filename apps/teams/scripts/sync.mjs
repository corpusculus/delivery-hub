#!/usr/bin/env node
// Template: copies tasks from Bugzilla and a Jira Server into Jira Cloud, closes the original when its Cloud issue is done,
// turns JFrog releases into Jira versions (the Releases page of Delivery Hub Teams), and records each run on a sync issue that Delivery Hub Teams reads
// (Settings → Other tools). Setup and settings: docs/SYNC.md.
// Run it every 15 minutes on a machine that reaches all three systems. DRY_RUN=1 only prints what it would do.
// Field ownership: the original owns the title and open/closed; Jira Cloud owns everything else (assignee, estimate, dates, work logs).
import { pathToFileURL } from 'node:url';

const env = process.env, DAY = 86400000;

// ---- what to do this run (pure, tested in test/sync.test.js) ----

/**
 * items: the original tool's tasks { id, title, url, open, changed (ISO) }.
 * cloud: Jira Cloud issues with this tool's label { key, extId, summary, done, resolved (ISO or null), updated (ISO) }.
 */
export function planSync(items, cloud) {
  const byId = new Map(cloud.map(c => [c.extId, c])), out = { create: [], update: [], closeCloud: [], closeSource: [], conflicts: [] };
  for (const it of items) {
    const c = byId.get(it.id);
    if (!c) { if (it.open) out.create.push(it); continue; } // closed before it was ever copied: nothing to do
    if (c.summary !== it.title.slice(0, 250)) out.update.push({ key: c.key, item: it });
    // Closed in the original: close the Cloud issue, unless someone changed it after (e.g. reopened it). Then a person decides.
    if (!it.open && !c.done) (Date.parse(c.updated) > Date.parse(it.changed) ? out.conflicts : out.closeCloud).push({ key: c.key, item: it });
    // Done in Cloud: close the original, unless someone changed it after (e.g. reopened it). Then a person decides.
    if (it.open && c.done) (Date.parse(it.changed) <= Date.parse(c.resolved) ? out.closeSource : out.conflicts).push({ key: c.key, item: it });
  }
  return out;
}

/**
 * releases: from JFrog [{ project, name, date, url, tickets }]. versions: the Jira projects' versions { CLD: [{ id, name, description, released, releaseDate }] }.
 * tasks: Cloud issues copied from Bugzilla { key, extId, fixVersions }. A release becomes a released Jira version with its link as the description;
 * Jira tasks of the Bugzilla tickets it fixes get it as Fix version.
 */
export function planReleases(releases, versions, tasks) {
  const out = { create: [], update: [], fix: [] }, byTicket = new Map(tasks.map(t => [t.extId, t]));
  for (const r of releases) {
    const v = (versions[r.project] ?? []).find(x => x.name === r.name);
    if (!v) out.create.push(r);
    else if (!v.released || v.releaseDate !== r.date || v.description !== r.url) out.update.push({ id: v.id, release: r });
    for (const id of r.tickets ?? []) {
      const t = byTicket.get(String(id));
      // A Jira version belongs to one project: only that project's tasks can carry it.
      if (t && t.key.split('-')[0] === r.project && !t.fixVersions.includes(r.name)) out.fix.push({ key: t.key, name: r.name });
    }
  }
  return out;
}

// ---- HTTP ----

async function http(base, path, auth, { method = 'GET', body } = {}) {
  const res = await fetch(base.replace(/\/$/, '') + path, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...auth }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(method + ' ' + path.split('?')[0] + ': HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return res.status === 204 ? null : res.json().catch(() => null);
}
const need = name => env[name] || fail('Set ' + name + ' (see docs/SYNC.md).');
const fail = msg => { throw new Error(msg); };
const since = days => new Date(Date.now() - days * DAY).toISOString();

// ---- Jira Cloud (the destination) ----

const cloud = () => {
  const url = need('JIRA_CLOUD_URL'), auth = { Authorization: 'Basic ' + Buffer.from(need('JIRA_CLOUD_EMAIL') + ':' + need('JIRA_CLOUD_TOKEN')).toString('base64') };
  // The original's id is kept on each copied issue as the hidden property relay.original, so no custom field is needed.
  const api = (path, opts) => http(url, '/rest/api/3' + path, auth, opts);
  const doc = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  /** A transition into the Done category, or into an open one; null when the workflow has none from here. */
  const move = async (key, category) => {
    const t = ((await api('/issue/' + key + '/transitions')).transitions ?? []).find(x => x.to?.statusCategory?.key === category);
    if (!t) throw new Error(key + ': no transition to a ' + category + ' status from here');
    await api('/issue/' + key + '/transitions', { method: 'POST', body: { transition: { id: t.id } } });
  };
  return {
    url,
    async issues(label) {
      const out = [];
      let nextPageToken;
      do {
        const page = await api('/search/jql', { method: 'POST', body: { jql: 'labels = "' + label + '"', fields: ['summary', 'status', 'resolutiondate', 'updated', 'fixVersions'], properties: ['relay.original'], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) } });
        for (const i of page.issues ?? []) out.push({ key: i.key, extId: String(i.properties?.['relay.original']?.id ?? ''), summary: i.fields.summary, done: i.fields.status?.statusCategory?.key === 'done', resolved: i.fields.resolutiondate ?? null, updated: i.fields.updated ?? null, fixVersions: (i.fields.fixVersions ?? []).map(v => v.name) });
        nextPageToken = page.isLast ? undefined : page.nextPageToken;
      } while (nextPageToken);
      return out;
    },
    async create(source, it) {
      const fields = { project: { key: need('CLOUD_PROJECT') }, issuetype: { name: env.CLOUD_ISSUE_TYPE || 'Task' }, summary: it.title.slice(0, 250), labels: [source.label], description: doc('From ' + source.name + ': ' + it.url) };
      const { key } = await api('/issue', { method: 'POST', body: { fields, properties: [{ key: 'relay.original', value: { id: it.id } }] } });
      // globalId makes the link idempotent: a rerun updates it instead of adding another.
      await api('/issue/' + key + '/remotelink', { method: 'POST', body: { globalId: source.label + ':' + it.id, object: { url: it.url, title: 'Open in ' + source.name + ' (' + it.id + ')' } } });
      return key;
    },
    rename: (key, title) => api('/issue/' + key, { method: 'PUT', body: { fields: { summary: title.slice(0, 250) } } }),
    async close(key, why) { await move(key, 'done'); await api('/issue/' + key + '/comment', { method: 'POST', body: { body: doc(why) } }); },
    heartbeat: (issue, run) => api('/issue/' + issue + '/properties/relay.sync', { method: 'PUT', body: run }),
    versions: key => api('/project/' + key + '/versions'),
    async createVersion(r) {
      const { id } = await api('/project/' + r.project);
      return api('/version', { method: 'POST', body: { name: r.name, projectId: Number(id), released: true, releaseDate: r.date, description: r.url } });
    },
    updateVersion: (id, r) => api('/version/' + id, { method: 'PUT', body: { released: true, releaseDate: r.date, description: r.url } }),
    addFixVersion: (key, name) => api('/issue/' + key, { method: 'PUT', body: { update: { fixVersions: [{ add: { name } }] } } })
  };
};

// ---- the original tools; adapt these two to your installations ----

/** Bugzilla REST (5.0+). BUGZILLA_QUERY narrows it, e.g. product=Portal&component=Login. */
function bugzilla() {
  const url = need('BUGZILLA_URL'), auth = { 'X-BUGZILLA-API-KEY': need('BUGZILLA_API_KEY') }, query = env.BUGZILLA_QUERY || '';
  const fields = 'include_fields=id,summary,is_open,last_change_time';
  const toItem = b => ({ id: String(b.id), title: b.summary, url: url.replace(/\/$/, '') + '/show_bug.cgi?id=' + b.id, open: b.is_open, changed: b.last_change_time });
  return {
    name: 'Bugzilla', label: env.BUGZILLA_LABEL || 'from-bugzilla', syncIssue: env.BUGZILLA_SYNC_ISSUE,
    // Open bugs, and bugs changed in the last 30 days (to see the ones closed since the last run).
    async list() {
      const [open, recent] = await Promise.all([
        http(url, '/rest/bug?' + fields + '&resolution=---' + (query ? '&' + query : ''), auth),
        http(url, '/rest/bug?' + fields + '&last_change_time=' + encodeURIComponent(since(30)) + (query ? '&' + query : ''), auth)
      ]);
      return [...new Map([...open.bugs, ...recent.bugs].map(b => [b.id, toItem(b)])).values()];
    },
    close: (id, key) => http(url, '/rest/bug/' + id, auth, { method: 'PUT', body: { status: env.BUGZILLA_CLOSE_STATUS || 'RESOLVED', resolution: env.BUGZILLA_CLOSE_RESOLUTION || 'FIXED', comment: { body: 'Done in Jira Cloud: ' + key } } })
  };
}

/** Jira Server / Data Center REST v2 with a personal access token. JIRA_SERVER_JQL picks the issues, e.g. project = SRV. */
function jiraServer() {
  const url = need('JIRA_SERVER_URL'), auth = { Authorization: 'Bearer ' + need('JIRA_SERVER_TOKEN') }, jql = need('JIRA_SERVER_JQL');
  return {
    name: 'Jira Server', label: env.JIRA_SERVER_LABEL || 'from-jira-server', syncIssue: env.JIRA_SERVER_SYNC_ISSUE,
    async list() {
      const out = [];
      for (let startAt = 0; ; startAt += 100) {
        const page = await http(url, '/rest/api/2/search?jql=' + encodeURIComponent('(' + jql + ') AND (resolution = Unresolved OR updated >= -30d)') + '&fields=summary,resolution,updated&maxResults=100&startAt=' + startAt, auth);
        out.push(...page.issues.map(i => ({ id: i.key, title: i.fields.summary, url: url.replace(/\/$/, '') + '/browse/' + i.key, open: !i.fields.resolution, changed: i.fields.updated })));
        if (startAt + 100 >= page.total) return out;
      }
    },
    async close(id, key) {
      const t = ((await http(url, '/rest/api/2/issue/' + id + '/transitions', auth)).transitions ?? []).find(x => x.to?.statusCategory?.key === 'done');
      if (!t) throw new Error(id + ': no transition to a done status from here');
      await http(url, '/rest/api/2/issue/' + id + '/transitions', auth, { method: 'POST', body: { transition: { id: t.id }, update: { comment: [{ add: { body: 'Done in Jira Cloud: ' + key } }] } } });
    }
  };
}

/**
 * JFrog: YOUR PART. Return the releases to show as Jira versions, e.g.
 *   [{ project: 'CLD', name: 'Portal 2.4.1', date: '2026-11-27', url: 'https://…/releases-local/portal/2.4.1/', tickets: ['4512', '4520'] }]
 * project: the Jira project the version belongs to (connected in Delivery Hub Teams). tickets: Bugzilla numbers it fixes (optional).
 * Example below: one folder per release under JFROG_REPO/JFROG_PATH (newest JFROG_LIMIT), and “Bug 4512” lines in its release notes file.
 */
function jfrog() {
  const url = need('JFROG_URL').replace(/\/$/, ''), auth = { Authorization: 'Bearer ' + need('JFROG_TOKEN') }, repo = need('JFROG_REPO'), project = need('JFROG_JIRA_PROJECT');
  const path = (env.JFROG_PATH || '').replace(/^\/|\/$/g, ''), notesFile = env.JFROG_NOTES_FILE || 'release-notes.txt';
  return {
    name: 'JFrog', syncIssue: env.JFROG_SYNC_ISSUE,
    async releases() {
      const list = await http(url, '/api/storage/' + repo + '/' + path + '?list&deep=0&listFolders=1', auth);
      const folders = (list.files ?? []).filter(f => f.folder).sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified))).slice(0, Number(env.JFROG_LIMIT) || 20);
      return Promise.all(folders.map(async f => {
        const folder = url + '/' + repo + '/' + (path ? path + '/' : '') + f.uri.replace(/^\//, '');
        const notes = await fetch(folder + '/' + notesFile, { headers: auth }).then(r => (r.ok ? r.text() : ''));
        return { project, name: (env.JFROG_NAME_PREFIX || '') + f.uri.replace(/^\//, ''), date: String(f.lastModified).slice(0, 10), url: folder + '/', tickets: [...notes.matchAll(/\bbug\s*#?\s*(\d+)/gi)].map(m => m[1]) };
      }));
    }
  };
}

/** JFrog releases → Jira versions, and Fix version on the Jira tasks of the tickets they fix. */
async function syncReleases(source, jc, dry) {
  const run = { at: new Date().toISOString(), created: 0, updated: 0, closed: 0, conflicts: 0, errors: 0, note: '' };
  const problem = (what, e) => { run.errors++; run.note ||= what + ': ' + e.message; console.error('JFrog', what, e.message); };
  try {
    const releases = await source.releases();
    const versions = Object.fromEntries(await Promise.all([...new Set(releases.map(r => r.project))].map(async k => [k, await jc.versions(k)])));
    const tasks = releases.some(r => r.tickets?.length) ? await jc.issues(env.BUGZILLA_LABEL || 'from-bugzilla') : [];
    const todo = planReleases(releases, versions, tasks);
    console.log('JFrog:', releases.length + ' releases · create ' + todo.create.length + ', update ' + todo.update.length + ', fix version ' + todo.fix.length);
    if (dry) { for (const r of todo.create) console.log('  would create version', r.project, r.name, r.date); for (const x of todo.fix) console.log('  would set fix version', x.key, x.name); return run; }
    for (const r of todo.create) await jc.createVersion(r).then(() => { run.created++; console.log('  created version', r.project, r.name); }, e => problem('version ' + r.name, e));
    for (const { id, release } of todo.update) await jc.updateVersion(id, release).then(() => run.updated++, e => problem('version ' + release.name, e));
    for (const { key, name } of todo.fix) await jc.addFixVersion(key, name).then(() => run.updated++, e => problem('fix version ' + key, e));
  } catch (e) { problem('run', e); }
  if (source.syncIssue) await jc.heartbeat(source.syncIssue, run).catch(e => console.error('JFrog sync issue', e.message));
  return run;
}

// ---- one run ----

async function syncOne(source, jc, dry) {
  const run = { at: new Date().toISOString(), created: 0, updated: 0, closed: 0, conflicts: 0, errors: 0, note: '' };
  const problem = (what, e) => { run.errors++; run.note ||= what + ': ' + e.message; console.error(source.name, what, e.message); };
  try {
    const todo = planSync(await source.list(), await jc.issues(source.label));
    console.log(source.name + ':', Object.entries(todo).map(([k, v]) => k + ' ' + v.length).join(', '));
    if (dry) { for (const [k, v] of Object.entries(todo)) for (const x of v) console.log('  would', k, x.key ?? '', (x.item ?? x).id, (x.item ?? x).title); return run; }
    for (const it of todo.create) await jc.create(source, it).then(key => { run.created++; console.log('  created', key, 'from', it.id); }, e => problem('create ' + it.id, e));
    for (const { key, item } of todo.update) await jc.rename(key, item.title).then(() => run.updated++, e => problem('update ' + key, e));
    for (const { key, item } of todo.closeCloud) await jc.close(key, 'Closed in ' + source.name + ': ' + item.url).then(() => run.closed++, e => problem('close ' + key, e));
    for (const { key, item } of todo.closeSource) await source.close(item.id, key).then(() => run.closed++, e => problem('close ' + item.id + ' in ' + source.name, e));
    run.conflicts = todo.conflicts.length;
    if (run.conflicts && !run.note) run.note = 'Closed on one side but changed on the other since, a person decides: ' + todo.conflicts.map(c => c.key).slice(0, 5).join(', ');
  } catch (e) { problem('run', e); }
  if (!source.syncIssue) console.warn(source.name + ': no sync issue set, so Delivery Hub Teams cannot show this run.');
  else await jc.heartbeat(source.syncIssue, run).catch(e => console.error(source.name, 'sync issue', e.message));
  return run;
}

export async function main() {
  const jc = cloud(), dry = env.DRY_RUN === '1';
  const sources = [env.BUGZILLA_URL && bugzilla(), env.JIRA_SERVER_URL && jiraServer()].filter(Boolean);
  if (!sources.length && !env.JFROG_URL) fail('Set BUGZILLA_URL, JIRA_SERVER_URL and/or JFROG_URL (see docs/SYNC.md).');
  let errors = 0;
  for (const source of sources) errors += (await syncOne(source, jc, dry)).errors;
  // After Bugzilla, so tickets copied this run already get their Fix version.
  if (env.JFROG_URL) errors += (await syncReleases(jfrog(), jc, dry)).errors;
  process.exitCode = errors ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });

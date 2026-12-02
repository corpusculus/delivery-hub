#!/usr/bin/env node
// Gets Jira projects ready for Delivery Hub Teams (ADMIN.md, "First-time setup"). Run it as a Jira admin:
//   npm run prepare-jira -- ABC DEF         check only: one ✓ / ✗ / · line per item, with what to do
//   npm run prepare-jira -- ABC DEF --fix   also turns on time tracking, creates the Team date field and puts it,
//                                           Original estimate and Due date on the projects' screens (company-managed projects)
// Never changes permissions: a permission scheme is usually shared by many projects, so it only reports them.
// Settings: JIRA_CLOUD_URL, JIRA_CLOUD_EMAIL, JIRA_CLOUD_TOKEN (the same as check-jira.mjs, docs/SYNC.md).
import { pathToFileURL } from 'node:url';

/** Jira permissions people need in a connected project, and what each is for. */
export const NEEDED = {
  BROWSE_PROJECTS: 'Browse projects (everyone on the team, and project managers)',
  WORK_ON_ISSUES: 'Work on issues (log time)',
  EDIT_ISSUES: 'Edit issues (set the Team date)',
  ASSIGN_ISSUES: 'Assign issues (team manager sets the assignee)',
  TRANSITION_ISSUES: 'Transition issues (status on start and finish, if turned on)',
  ADD_COMMENTS: 'Add comments (date and plan change notes)'
};
// Forge apps read a project through this project role; Jira's default permission schemes grant it Browse.
const APP_ROLE = 'atlassian-addons-project-access';

/** Who a permission grant is for, in words. */
export function holderName(h = {}) {
  if (h.type === 'projectRole') return 'role ' + (h.projectRole?.name ?? h.parameter);
  if (h.type === 'group') return 'group ' + (h.group?.name ?? h.parameter);
  if (h.type === 'applicationRole') return h.parameter ? 'everyone with ' + h.parameter : 'every logged-in user';
  if (h.type === 'anyone') return 'anyone';
  return h.type + (h.parameter ? ' ' + h.parameter : '');
}

/** For each needed permission, who has it in a scheme's grants ([] = nobody); and whether the app itself can read the project. */
export function permissionReport(grants) {
  const holders = Object.fromEntries(Object.keys(NEEDED).map(k => [k, grants.filter(g => g.permission === k).map(g => holderName(g.holder))]));
  const appCanRead = grants.some(g => g.permission === 'BROWSE_PROJECTS' && (g.holder?.type === 'anyone' || (g.holder?.type === 'projectRole' && g.holder.projectRole?.name === APP_ROLE)));
  return { holders, appCanRead };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const keys = argv.filter(a => !a.startsWith('--')).map(k => k.toUpperCase()), fix = argv.includes('--fix');
  const missing = ['JIRA_CLOUD_URL', 'JIRA_CLOUD_EMAIL', 'JIRA_CLOUD_TOKEN'].filter(k => !env[k]);
  if (!keys.length || missing.length) {
    console.error('Usage: npm run prepare-jira -- PROJECTKEY [MORE KEYS] [--fix]' + (missing.length ? '\nSet ' + missing.join(', ') + ' first (a Jira admin\'s login and API token).' : ''));
    return 1;
  }
  const base = env.JIRA_CLOUD_URL.replace(/\/$/, '');
  const auth = 'Basic ' + Buffer.from(env.JIRA_CLOUD_EMAIL + ':' + env.JIRA_CLOUD_TOKEN).toString('base64');
  const api = async (method, path, body) => {
    const res = await fetch(base + '/rest/api/3' + path, { method, headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
    return res.status === 204 ? null : res.json().catch(() => null);
  };
  let failed = 0;
  const line = (mark, text) => console.log(mark + ' ' + text);
  const check = async (what, fn) => {
    try { const said = await fn(); line('✓', what + (said ? ': ' + said : '')); return true; }
    catch (e) { failed++; line('✗', what + ': ' + e.message); return false; }
  };
  const todo = fix ? '' : '; run again with --fix to do it';

  const admin = await check('Jira admin login', async () => {
    const me = await api('GET', '/myself');
    if (!(await api('GET', '/mypermissions?permissions=ADMINISTER')).permissions?.ADMINISTER?.havePermission) throw new Error(me.displayName + ' is not a Jira admin; use a Jira admin\'s email and API token');
    return me.displayName;
  });
  if (!admin) return 1;

  await check('Time tracking (Original estimate, Log work)', async () => {
    if ((await api('GET', '/configuration/timetracking'))?.key) return 'on'; // 204, no body, when it is off
    if (!fix) throw new Error('off' + todo + ', or Jira settings → Work items → Time tracking → Activate');
    const provider = (await api('GET', '/configuration/timetracking/list')).find(p => /jira/i.test(p.key)) ?? {};
    await api('PUT', '/configuration/timetracking', { key: provider.key });
    return 'turned on';
  });

  let teamDate;
  await check('Team date field', async () => {
    const found = (await api('GET', '/field')).filter(f => f.custom && f.name.trim().toLowerCase() === 'team date');
    teamDate = found.find(f => f.schema?.custom?.endsWith(':datepicker'));
    if (!teamDate && found.length) throw new Error('a field named Team date exists but is not a Date picker; rename it, or make a Date picker field and enter its id in the app\'s settings');
    if (!teamDate && !fix) throw new Error('missing' + todo + ', or Jira settings → Work items → Fields → Create field → Date picker, named Team date');
    if (!teamDate) teamDate = await api('POST', '/field', { name: 'Team date', description: 'The date the team agrees to deliver; set by Delivery Hub Teams.', type: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker', searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:daterange' });
    return (found.length ? '' : 'created, ') + teamDate.id + ' (enter it in Delivery Hub Teams settings → Estimation → Team date field)';
  });
  const wanted = [{ id: 'timetracking', name: 'Time tracking' }, { id: 'duedate', name: 'Due date' }, ...(teamDate ? [{ id: teamDate.id, name: 'Team date' }] : [])];

  for (const key of keys) {
    console.log('\n' + key);
    let project;
    if (!await check('Project', async () => { project = await api('GET', '/project/' + key); return project.name + (project.style === 'next-gen' ? ' (team-managed)' : ' (company-managed)'); })) continue;

    if (project.style === 'next-gen') {
      // Team-managed projects keep their own fields; Jira has no public API to change them, so only check the create screen.
      await check('Fields on the create screen', async () => {
        const page = await api('GET', `/issue/createmeta/${key}/issuetypes?maxResults=50`), types = (page.issueTypes ?? page.values ?? []).filter(t => !t.subtask);
        const lacking = Object.fromEntries(wanted.map(w => [w.name, []]));
        for (const t of types) {
          const r = await api('GET', `/issue/createmeta/${key}/issuetypes/${t.id}?maxResults=200`), have = new Set((r.fields ?? r.values ?? r.results ?? []).map(f => f.fieldId));
          for (const w of wanted) if (!have.has(w.id)) lacking[w.name].push(t.name);
        }
        const gaps = Object.entries(lacking).filter(([, ts]) => ts.length).map(([f, ts]) => f + ' missing on ' + ts.join(', '));
        if (gaps.length) throw new Error(gaps.join('; ') + '. Add them by hand: Project settings → Work types → each type → drag the field in');
        return 'all there';
      });
    } else {
      await check('Fields on the screens', async () => {
        const scheme = (await api('GET', '/issuetypescreenscheme/project?projectId=' + project.id)).values?.[0]?.issueTypeScreenScheme?.id;
        const maps = (await api('GET', '/issuetypescreenscheme/mapping?maxResults=100&issueTypeScreenSchemeId=' + scheme)).values ?? [];
        const screenSchemes = (await api('GET', '/screenscheme?maxResults=100&' + [...new Set(maps.map(m => m.screenSchemeId))].map(id => 'id=' + id).join('&'))).values ?? [];
        const ids = [...new Set(screenSchemes.flatMap(s => Object.values(s.screens ?? {})))];
        const names = Object.fromEntries(((await api('GET', '/screens?maxResults=100&' + ids.map(id => 'id=' + id).join('&'))).values ?? []).map(s => [s.id, s.name]));
        const added = [], gaps = [];
        for (const id of ids) {
          const tabs = await api('GET', `/screens/${id}/tabs?projectKey=${key}`);
          if (!tabs?.length) continue;
          const on = new Set((await Promise.all(tabs.map(t => api('GET', `/screens/${id}/tabs/${t.id}/fields?projectKey=${key}`)))).flat().map(f => f.id));
          for (const w of wanted.filter(w => !on.has(w.id))) {
            if (fix) { await api('POST', `/screens/${id}/tabs/${tabs[0].id}/fields`, { fieldId: w.id }); added.push(w.name + ' → ' + (names[id] ?? id)); }
            else gaps.push(w.name + ' missing on “' + (names[id] ?? id) + '”');
          }
        }
        if (gaps.length) throw new Error(gaps.join('; ') + todo);
        return added.length ? 'added ' + added.join(', ') + ' (other projects using these screens get the fields too)' : 'all there';
      });
    }

    // Report only: a permission scheme is usually shared by many projects.
    try {
      const scheme = await api('GET', `/project/${key}/permissionscheme`);
      const { holders, appCanRead } = permissionReport((await api('GET', `/permissionscheme/${scheme.id}/permission?expand=all`)).permissions ?? []);
      for (const [k, what] of Object.entries(NEEDED)) {
        if (holders[k].length) line('✓', what + ': ' + holders[k].join(', '));
        else { failed++; line('✗', what + ': nobody; add your team to it in permission scheme “' + scheme.name + '”'); }
      }
      if (appCanRead) line('✓', 'The app can read the project (for its 5-minute refresh)');
      else { failed++; line('✗', 'The app cannot read the project, so its 5-minute refresh skips it (Refresh by hand still works): in permission scheme “' + scheme.name + '” give Browse projects to the project role ' + APP_ROLE); }
    } catch (e) {
      line('·', 'Permissions not readable (' + e.message.slice(0, 60) + '). ' + (project.style === 'next-gen' ? 'Team-managed: Project settings → Access, give the team Member access.' : ''));
    }

    await check('Statuses', async () => {
      const names = [...new Set((await api('GET', `/project/${key}/statuses`)).flatMap(t => t.statuses.map(s => s.name)))];
      return names.join(', ') + ' (optional: pick the start and finish ones in settings → Status when work starts / finishes)';
    });
  }

  console.log(failed ? `\n${failed} item${failed === 1 ? '' : 's'} to fix (✗ above).` : '\nAll good. Next: Delivery Hub Teams settings → Projects → connect ' + keys.join(', ') + '.');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then(code => { process.exitCode = code; }, e => { console.error(e.message); process.exitCode = 1; });

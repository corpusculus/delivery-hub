// In-memory Jira with the same interface as the Forge client (src/index.js), for `npm run dev` and tests.
// `data` = { issues: [{ id, key, fields, properties, worklogs? }], links: [{ id, from, to, type }], projects?, users?, next }.
// `save` is called after each change. Issues without fields.project belong to the first project.
export const START_FIELD = 'customfield_10015';
export const TEAM_DATE_FIELD = 'customfield_10050';
const LINK_TYPES = [{ name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, { name: 'Relates', inward: 'relates to', outward: 'relates to' }];
const ISSUE_TYPES = [{ id: '10001', name: 'Task' }, { id: '10002', name: 'Epic' }, { id: '10003', name: 'Milestone' }, { id: '10004', name: 'Sub-task', subtask: true }];

export const DEMO_USERS = ['Ana Horvat', 'Marko Babić', 'Ivana Kovač', 'Luka Novak', 'Petra Jurić', 'Tomislav Perić'].map((n, i) => ({ accountId: 'u' + (i + 1), displayName: n }));

const assigneeOf = a => (a?.accountId ? { accountId: a.accountId, displayName: DEMO_USERS.find(u => u.accountId === a.accountId)?.displayName ?? a.accountId } : null);

export function createFakeJira(data, { save = () => {}, fail = new Set(), projectKey = 'ADMS' } = {}) {
  const projects = data.projects ?? [{ id: '10000', key: projectKey, name: 'ADMS Delivery' }];
  const projectOf = i => i.fields.project?.id ?? projects[0].id;
  const byId = id => data.issues.find(i => i.id === String(id)) ?? (() => { throw new Error('Issue does not exist or you do not have permission to see it.'); })();
  const view = issue => ({
    ...issue,
    fields: {
      ...issue.fields,
      project: { id: projectOf(issue) },
      issuelinks: data.links.filter(l => l.from === issue.id || l.to === issue.id).map(l => {
        const type = LINK_TYPES.find(t => t.name === l.type), other = byId(l.from === issue.id ? l.to : l.from);
        return { id: l.id, type, [l.from === issue.id ? 'outwardIssue' : 'inwardIssue']: { id: other.id, key: other.key } };
      })
    }
  });
  const changed = () => save(data);
  return {
    async search({ jql, maxResults = 50, nextPageToken, fields }) {
      maxResults = Math.min(maxResults, String(fields) === 'id' ? 5000 : 100); // Jira's most per page: 5,000 ids, or 100 issues with fields
      // Any project the JQL names matches, as Jira does for "project = X AND (...) OR (project = Y".
      const ids = /id in \(([^)]*)\)/.exec(jql)?.[1].split(',').map(s => s.trim()), named = [...jql.matchAll(/project = (\d+)/g)].map(m => m[1]);
      const all = data.issues.filter(i => (!ids || ids.includes(i.id)) && (!named.length || named.includes(projectOf(i))) && (!/timespent > 0/.test(jql) || i.fields.timespent > 0)), from = Number(nextPageToken ?? 0), page = all.slice(from, from + maxResults);
      const more = from + maxResults < all.length;
      // Like Jira, the search lists worklogs without their properties.
      const shown = page.map(i => { const v = view(i), w = i.worklogs ?? []; if (fields?.includes('worklog')) v.fields.worklog = { total: w.length, maxResults: 20, worklogs: w.slice(0, 20).map(({ properties, ...l }) => l) }; return v; });
      return { issues: structuredClone(shown), isLast: !more, ...(more ? { nextPageToken: String(from + maxResults) } : {}) };
    },
    async editIssue(id, { fields = {}, properties = [] }) {
      const issue = byId(id);
      if (fail.has(issue.id)) throw new Error('Field "' + START_FIELD + '" cannot be set. It is not on the appropriate screen, or unknown.');
      Object.assign(issue.fields, structuredClone(fields), 'assignee' in fields ? { assignee: assigneeOf(fields.assignee) } : {});
      issue.properties ??= {};
      for (const p of properties) issue.properties[p.key] = structuredClone(p.value);
      changed();
    },
    async createIssues(updates) {
      const issues = [], errors = [];
      updates.forEach((u, n) => {
        if (!u.fields.summary) return errors.push({ failedElementNumber: n, elementErrors: { errors: { summary: 'You must specify a summary of the issue.' } } });
        if (u.fields.assignee && !DEMO_USERS.some(x => x.accountId === u.fields.assignee.accountId)) return errors.push({ failedElementNumber: n, elementErrors: { errors: { assignee: 'User cannot be assigned issues.' } } });
        const id = String(data.next++);
        const type = ISSUE_TYPES.find(t => t.id === u.fields.issuetype?.id) ?? ISSUE_TYPES[0];
        const project = projects.find(p => p.id === u.fields.project?.id) ?? projects[0];
        data.issues.push({ id, key: project.key + '-' + (Math.max(0, ...data.issues.filter(i => projectOf(i) === project.id).map(i => Number(i.key.split('-')[1]))) + 1), fields: { project: { id: project.id }, summary: u.fields.summary, labels: u.fields.labels ?? [], issuetype: { name: type.name }, status: { name: 'To Do', statusCategory: { key: 'new' } }, duedate: u.fields.duedate ?? null, [START_FIELD]: null, created: new Date().toISOString(), assignee: assigneeOf(u.fields.assignee), description: u.fields.description ?? null, reporter: { accountId: 'me' } }, properties: Object.fromEntries((u.properties ?? []).map(p => [p.key, p.value])) });
        issues.push({ id, key: data.issues.at(-1).key });
      });
      changed();
      return { issues, errors };
    },
    async addLink({ type, inwardIssue, outwardIssue }) {
      byId(inwardIssue.id); byId(outwardIssue.id);
      data.links.push({ id: String(data.next++), from: String(inwardIssue.id), to: String(outwardIssue.id), type: type.name });
      changed();
    },
    async deleteLink(id) {
      if (!data.links.some(l => l.id === id)) throw new Error('The issue link does not exist.');
      data.links = data.links.filter(l => l.id !== id);
      changed();
    },
    fields: async () => [{ id: START_FIELD, name: 'Start date', schema: { type: 'date' } }, { id: TEAM_DATE_FIELD, name: 'Team date', schema: { type: 'date' } },
      { id: 'duedate', name: 'Due date', schema: { type: 'date' } }, { id: 'customfield_10020', name: 'Target end', schema: { type: 'date' } }],
    linkTypes: async () => LINK_TYPES,
    issueTypes: async () => ISSUE_TYPES,
    canBrowse: async ids => new Set(ids.map(String)),
    worklogs: async id => structuredClone(byId(id).worklogs ?? []),
    worklogsById: async ids => structuredClone(data.issues.flatMap(i => i.worklogs ?? []).filter(w => ids.includes(String(w.id)))),
    issuesById: async ids => structuredClone(data.issues.filter(i => ids.includes(i.id)).map(view)),
    issuesByKey: async keys => structuredClone(data.issues.filter(i => keys.includes(i.key)).map(view)),
    /** Worklogs written by the app (imported hours). */
    async addWorklog(id, body) {
      const issue = byId(id);
      (issue.worklogs ??= []).push({ id: String(data.next++), author: { accountId: 'app', accountType: 'app' }, ...structuredClone(body) });
      issue.fields.timespent = issue.worklogs.reduce((s, w) => s + w.timeSpentSeconds, 0);
      changed();
    },
    async updateWorklog(id, wid, body) {
      const issue = byId(id), w = (issue.worklogs ?? []).find(x => x.id === wid) ?? (() => { throw new Error('Cannot find worklog with id: ' + wid); })();
      Object.assign(w, structuredClone(body));
      issue.fields.timespent = issue.worklogs.reduce((s, x) => s + x.timeSpentSeconds, 0);
      changed();
    },
    issueDescription: async id => structuredClone({ description: byId(id).fields.description ?? null, project: { id: projectOf(byId(id)) } }),
    comments: async (id, n) => structuredClone([...(byId(id).comments ?? [])].reverse().slice(0, n)),
    async addComment(id, body) {
      (byId(id).comments ??= []).push({ id: String(data.next++), author: { displayName: 'You' }, created: new Date().toISOString(), body: structuredClone(body) });
      changed();
    },
    userNames: async ids => Object.fromEntries(DEMO_USERS.filter(u => ids.includes(u.accountId)).map(u => [u.accountId, u.displayName])),
    assignableUsers: async () => structuredClone(DEMO_USERS.map(u => ({ ...u, active: true }))),
    users: async query => DEMO_USERS.filter(u => u.displayName.toLowerCase().includes(String(query).toLowerCase())),
    projects: async (query = '') => projects.filter(p => (p.name + p.key).toLowerCase().includes(query.toLowerCase())),
    isSiteAdmin: async () => true,
    groups: async () => ['jira-software-users'],
    /** The app's custom fields (in Jira, set as the app). */
    async setPlanFields(items) { for (const x of items) Object.assign(byId(x.id).fields, { 'pm-schedule-status': x.status, 'pm-total-slack': x.slack }); changed(); },
    canBrowseProject: async id => projects.some(p => p.id === String(id)),
    async setProjectProperty(id, key, value) { ((data.projectProperties ??= {})[id] ??= {})[key] = structuredClone(value); changed(); }
  };
}

// In-memory Jira with the same interface as the Forge client (src/index.js), for `npm run dev` and tests.
// `data` = { issues: [{ id, key, fields, properties }], links: [{ id, from, to, type }], next }. `save` is called after each change.
export const START_FIELD = 'customfield_10015';
const LINK_TYPES = [{ name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, { name: 'Relates', inward: 'relates to', outward: 'relates to' }];
const ISSUE_TYPES = [{ id: '10001', name: 'Task' }, { id: '10002', name: 'Epic' }, { id: '10003', name: 'Milestone' }, { id: '10004', name: 'Sub-task', subtask: true }];

export function createFakeJira(data, { save = () => {}, fail = new Set(), projectKey = 'ADMS' } = {}) {
  const byId = id => data.issues.find(i => i.id === String(id)) ?? (() => { throw new Error('Issue does not exist or you do not have permission to see it.'); })();
  const view = issue => ({
    ...issue,
    fields: {
      ...issue.fields,
      issuelinks: data.links.filter(l => l.from === issue.id || l.to === issue.id).map(l => {
        const type = LINK_TYPES.find(t => t.name === l.type), other = byId(l.from === issue.id ? l.to : l.from);
        return { id: l.id, type, [l.from === issue.id ? 'outwardIssue' : 'inwardIssue']: { id: other.id, key: other.key } };
      })
    }
  });
  const changed = () => save(data);
  return {
    async search({ jql, maxResults = 50, nextPageToken }) {
      const ids = /id in \(([^)]*)\)/.exec(jql)?.[1].split(',').map(s => s.trim());
      const all = data.issues.filter(i => !ids || ids.includes(i.id)), from = Number(nextPageToken ?? 0), page = all.slice(from, from + maxResults);
      const more = from + maxResults < all.length;
      return { issues: structuredClone(page.map(view)), isLast: !more, ...(more ? { nextPageToken: String(from + maxResults) } : {}) };
    },
    async editIssue(id, { fields = {}, properties = [] }) {
      const issue = byId(id);
      if (fail.has(issue.id)) throw new Error('Field "' + START_FIELD + '" cannot be set. It is not on the appropriate screen, or unknown.');
      Object.assign(issue.fields, structuredClone(fields));
      issue.properties ??= {};
      for (const p of properties) issue.properties[p.key] = structuredClone(p.value);
      changed();
    },
    async createIssues(updates) {
      const issues = [], errors = [];
      updates.forEach((u, n) => {
        if (!u.fields.summary) return errors.push({ failedElementNumber: n, elementErrors: { errors: { summary: 'You must specify a summary of the issue.' } } });
        const id = String(data.next++), key = projectKey + '-' + (Math.max(0, ...data.issues.map(i => Number(i.key.split('-')[1]))) + 1);
        const type = ISSUE_TYPES.find(t => t.id === u.fields.issuetype?.id) ?? ISSUE_TYPES[0];
        data.issues.push({ id, key, fields: { summary: u.fields.summary, issuetype: { name: type.name }, status: { name: 'To Do', statusCategory: { key: 'new' } }, duedate: null, [START_FIELD]: null }, properties: {} });
        issues.push({ id, key });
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
    fields: async () => [{ id: START_FIELD, name: 'Start date', schema: { type: 'date' } }, { id: 'duedate', name: 'Due date', schema: { type: 'date' } }, { id: 'customfield_10020', name: 'Target end', schema: { type: 'date' } }],
    linkTypes: async () => LINK_TYPES,
    issueTypes: async () => ISSUE_TYPES,
    canBrowse: async ids => new Set(ids.map(String))
  };
}

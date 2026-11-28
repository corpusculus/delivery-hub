// Fictional ADMS implementation project for `npm run dev`. Jira dates are published from the engine so the demo opens with no pending changes.
import { START_FIELD } from './fake-jira.js';
import { toPlan, propertyOf } from './jira-map.js';
import { schedule } from './scheduler/schedule.js';
import { DEFAULT_CALENDAR } from './scheduler/calendar.js';

export const DEMO_PROJECT = '10000';
export const demoSettings = () => ({
  projectStart: '2026-11-16', jql: '', linkType: 'Blocks', startField: START_FIELD, taskType: '10001', milestoneType: '10003',
  calendar: { ...DEFAULT_CALENDAR, holidays: ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01'] }
});

const D = 480;
// [ref, outline level, name, days, status, assignee, links "ref[type][lag days]", extra]
const ROWS = [
  ['1', 0, 'Initiation'],
  ['1.1', 1, 'Project kick-off', 1, 'Done', 'Ana Horvat', '', { spent: 8 }],
  ['1.2', 1, 'Requirements workshops', 5, 'Done', 'Marko Babić', '1.1', { spent: 44 }],
  ['1.3', 1, 'Requirements signed off', 0, 'Done', 'Ana Horvat', '1.2'],
  ['2', 0, 'Design'],
  ['2.1', 1, 'Network model design', 10, 'In Progress', 'Ivana Kovač', '1.3', { spent: 30 }],
  ['2.2', 1, 'SCADA integration design', 8, 'In Progress', 'Luka Novak', '2.1SS+3'],
  ['2.3', 1, 'Design review', 2, 'To Do', 'Ana Horvat', '2.1,2.2'],
  ['2.4', 1, 'Design approved', 0, 'To Do', 'Ana Horvat', '2.3'],
  ['3', 0, 'Build'],
  ['3.1', 1, 'Configure network model', 15, 'To Do', 'Ivana Kovač', '2.4'],
  ['3.2', 1, 'Build SCADA interface', 12, 'To Do', 'Luka Novak', '2.4'],
  ['3.3', 1, 'Configure outage management', 10, 'To Do', 'Petra Jurić', '3.1SS+5'],
  ['3.4', 1, 'Reports and dashboards', 6, 'To Do', '', '3.3FF'],
  ['4', 0, 'Test'],
  ['4.1', 1, 'Factory acceptance test', 10, 'To Do', 'Marko Babić', '3.1,3.2,3.4'],
  ['4.2', 1, 'Site acceptance test', 10, 'To Do', 'Marko Babić', '4.1+2'],
  ['4.3', 1, 'Site acceptance passed', 0, 'To Do', 'Ana Horvat', '4.2', { deadline: '2027-04-09' }],
  ['5', 0, 'Go-live'],
  ['5.1', 1, 'Operator training', 5, 'To Do', 'Petra Jurić', '4.2SS+5'],
  ['5.2', 1, 'Cutover', 3, 'To Do', 'Luka Novak', '4.3,5.1'],
  ['5.3', 1, 'Go-live', 0, 'To Do', 'Ana Horvat', '5.2', { deadline: '2027-04-30' }],
  ['5.4', 1, 'Hypercare', 10, 'To Do', 'Ivana Kovač', '5.3']
];

export function demoJira() {
  const settings = demoSettings(), issues = [], links = [], idOf = new Map();
  let next = 10100;
  ROWS.forEach(([ref, level, name, days, status = 'To Do', assignee = '', , extra = {}], i) => {
    const id = String(next++), parentRef = level ? ref.split('.').slice(0, -1).join('.') : null;
    idOf.set(ref, id);
    issues.push({
      id, key: 'ADMS-' + (i + 1),
      fields: {
        summary: name, issuetype: { name: level ? (days === 0 ? 'Milestone' : 'Task') : 'Epic' },
        status: { name: status, statusCategory: { key: status === 'Done' ? 'done' : status === 'In Progress' ? 'indeterminate' : 'new' } },
        assignee: assignee ? { displayName: assignee } : null, duedate: null, [START_FIELD]: null,
        timeoriginalestimate: days ? days * 8 * 3600 : null, timespent: extra.spent ? extra.spent * 3600 : null
      },
      properties: { pmplanner: { v: 1, parent: parentRef ? idOf.get(parentRef) : null, order: i, duration: (days ?? 0) * D, ...(days === 0 ? { milestone: true } : {}), ...(extra.deadline ? { deadline: extra.deadline } : {}), ...(status === 'In Progress' ? { progress: 40 } : {}) } }
    });
  });
  ROWS.forEach(([ref, , , , , , deps = '']) => {
    for (const d of deps.split(',').filter(Boolean)) {
      const [, pred, type = 'FS', lag = '0'] = /^([\d.]+)(FS|SS|FF|SF)?([+-]\d+)?$/.exec(d);
      const from = idOf.get(pred), to = idOf.get(ref);
      links.push({ id: String(next++), from, to, type: 'Blocks' });
      if (type !== 'FS' || Number(lag)) issues.find(i => i.id === to).properties.pmplanner.preds = { ...issues.find(i => i.id === to).properties.pmplanner.preds, [from]: { type, lag: Number(lag) * D } };
    }
  });
  // Publish the schedule into the Jira date fields.
  const data = { issues, links, next };
  const plan = { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan(issues.map(i => ({ ...i, fields: { ...i.fields, issuelinks: links.filter(l => l.from === i.id).map(l => ({ id: l.id, type: { name: 'Blocks' }, outwardIssue: { id: l.to } })) } })), settings) };
  const result = schedule(plan);
  for (const t of plan.tasks) {
    const issue = issues.find(i => i.id === t.id), row = result.byId.get(t.id);
    issue.fields[START_FIELD] = row.startDate; issue.fields.duedate = row.finishDate;
    issue.properties.pmplanner = propertyOf(t, plan.links);
  }
  return data;
}

// Fictional ADMS implementation project for `npm run dev`. Jira dates are published from the engine so the demo opens with no pending changes.
import { START_FIELD, DEMO_USERS } from './fake-jira.js';
import { toPlan, propertyOf, publishedOf, RAID_LABELS } from './jira-map.js';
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

const SCU_ROWS = [
  ['1', 0, 'SCADA upgrade'],
  ['1.1', 1, 'Hardware delivery', 10, 'In Progress', 'Tomislav Perić', '', { spent: 20 }],
  ['1.2', 1, 'RTU firmware update', 8, 'To Do', 'Luka Novak', '1.1'],
  ['1.3', 1, 'Front-end migration', 12, 'To Do', 'Luka Novak', '1.2'],
  ['1.4', 1, 'Integration test with ADMS', 5, 'To Do', 'Marko Babić', '1.3'],
  ['1.5', 1, 'Upgrade complete', 0, 'To Do', 'Tomislav Perić', '1.4', { deadline: '2027-03-15' }]
];
const RAID = [
  ['raid-risk', 'Vendor SCADA interface specification late', 'Ivana Kovač', { probability: 4, impact: 4, mitigation: 'Weekly vendor call; build against draft spec.', cost: 15000, days: 10, tasks: ['3.2'] }],
  ['raid-risk', 'Key network engineer unavailable in January', 'Ana Horvat', { probability: 2, impact: 5, mitigation: 'Cross-train backup engineer.', days: 5, tasks: ['3.1'] }],
  ['raid-risk', 'GIS data quality below expectation', 'Ivana Kovač', { probability: 3, impact: 3, mitigation: 'Data quality sprint before configuration.', cost: 8000, tasks: ['3.1'] }],
  ['raid-assumption', 'Customer provides test environment by December', 'Ana Horvat', {}],
  ['raid-issue', 'Firewall rules for SCADA link not approved', 'Luka Novak', { probability: 5, impact: 3, tasks: ['3.2'] }],
  ['change-request', 'Add DER hosting capacity module', 'Ana Horvat', { cost: 42000, days: 15 }]
];

const userId = name => DEMO_USERS.find(u => u.displayName === name)?.accountId;
/** Planning details of a demo row: who works on it, extra costs, stage gate. `rid` maps a person's name to a resource id. */
const details = (name, days, assignee, rid) => ({
  ...(assignee && days ? { assignments: [{ resource: rid(assignee), units: 100, role: 'primary' }, ...(['Ivana Kovač', 'Luka Novak'].includes(assignee) && days > 5 ? [{ resource: rid(assignee === 'Luka Novak' ? 'Tomislav Perić' : 'Ana Horvat'), units: 0, role: 'backup' }] : [])], work: days * D } : {}),
  ...(name === 'Factory acceptance test' ? { costs: [{ name: 'FAT venue and travel', amount: 6500, kind: 'fixed' }] } : {}),
  ...(name === 'Hardware delivery' ? { costs: [{ name: 'RTU hardware', amount: 48000, kind: 'material' }] } : {}),
  ...(name === 'Design approved' || name === 'Site acceptance passed' ? { gate: { status: 'pending' } } : {})
});
const isoAdd = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/** One demo project's issues and links (ids from `state.next`). */
function buildProject(state, project, rows, settings) {
  const issues = [], links = [], idOf = new Map();
  rows.forEach(([ref, level, name, days, status = 'To Do', assignee = '', , extra = {}], i) => {
    const id = String(state.next++), parentRef = level ? ref.split('.').slice(0, -1).join('.') : null, who = userId(assignee);
    idOf.set(ref, id);
    const worklogs = extra.spent ? Array.from({ length: Math.ceil(extra.spent / 8) }, (_, k) => ({ author: { accountId: who }, started: isoAdd(settings.projectStart, k + i) + 'T09:00:00.000+0000', timeSpentSeconds: Math.min(8, extra.spent - k * 8) * 3600 })) : [];
    issues.push({
      id, key: project.key + '-' + (i + 1), worklogs,
      fields: {
        project: { id: project.id }, summary: name, issuetype: { name: level ? (days === 0 ? 'Milestone' : 'Task') : 'Epic' }, labels: [],
        status: { name: status, statusCategory: { key: status === 'Done' ? 'done' : status === 'In Progress' ? 'indeterminate' : 'new' } },
        assignee: assignee ? { displayName: assignee, accountId: who } : null, duedate: null, [START_FIELD]: null, created: settings.projectStart + 'T08:00:00.000+0000',
        resolutiondate: status === 'Done' ? isoAdd(settings.projectStart, i + days) + 'T16:00:00.000+0000' : null,
        timeoriginalestimate: days ? days * 8 * 3600 : null, timespent: extra.spent ? extra.spent * 3600 : null
      },
      properties: { pmplanner: { v: 1, parent: parentRef ? idOf.get(parentRef) : null, order: i, duration: (days ?? 0) * D, ...(days === 0 ? { milestone: true } : {}), ...(extra.deadline ? { deadline: extra.deadline } : {}), ...(status === 'In Progress' ? { progress: 40 } : {}),
        ...details(name, days, assignee, userId) } }
    });
  });
  rows.forEach(([ref, , , , , , deps = '']) => {
    for (const d of deps.split(',').filter(Boolean)) {
      const [, pred, type = 'FS', lag = '0'] = /^([\d.]+)(FS|SS|FF|SF)?([+-]\d+)?$/.exec(d);
      const from = idOf.get(pred), to = idOf.get(ref);
      links.push({ id: String(state.next++), from, to, type: 'Blocks' });
      if (type !== 'FS' || Number(lag)) issues.find(i => i.id === to).properties.pmplanner.preds = { ...issues.find(i => i.id === to).properties.pmplanner.preds, [from]: { type, lag: Number(lag) * D } };
    }
  });
  // Publish the schedule into the Jira date fields.
  const plan = { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan(issues.map(i => ({ ...i, fields: { ...i.fields, issuelinks: links.filter(l => l.from === i.id).map(l => ({ id: l.id, type: { name: 'Blocks' }, outwardIssue: { id: l.to } })) } })), settings) };
  const result = schedule(plan);
  for (const t of plan.tasks) {
    const issue = issues.find(i => i.id === t.id), row = result.byId.get(t.id);
    issue.fields[START_FIELD] = row.startDate; issue.fields.duedate = row.finishDate;
    issue.properties.pmplanner = { ...propertyOf(t, plan.links), pub: publishedOf(t, row, settings.calendar.dayMinutes) };
  }
  return { issues, links, idOf };
}

export const DEMO_PROJECTS = [{ id: DEMO_PROJECT, key: 'ADMS', name: 'ADMS Delivery' }, { id: '10001', key: 'SCU', name: 'SCADA Upgrade' }];
export const demoSettings2 = () => ({ ...demoSettings(), projectStart: '2026-12-01', priority: 700, budget: 90000 });

export function demoJira() {
  const state = { next: 10100 };
  const adms = buildProject(state, DEMO_PROJECTS[0], ROWS, demoSettings()), scu = buildProject(state, DEMO_PROJECTS[1], SCU_ROWS, demoSettings2());
  // RAID log and change requests: Jira issues with a label in the ADMS project.
  const raid = RAID.map(([label, name, owner, r], i) => ({ id: String(state.next++), key: 'ADMS-' + (ROWS.length + i + 1), worklogs: [],
    fields: { project: { id: DEMO_PROJECT }, summary: name, labels: [label], issuetype: { name: label === 'change-request' ? 'Task' : 'Task' }, status: { name: 'Open', statusCategory: { key: 'new' } }, assignee: { displayName: owner, accountId: userId(owner) }, created: '2026-11-20T09:00:00.000+0000', duedate: null },
    properties: { pmplanner: { v: 1, raid: { probability: r.probability ?? null, impact: r.impact ?? null, mitigation: r.mitigation ?? '', cost: r.cost ?? null, days: r.days ?? null, tasks: (r.tasks ?? []).map(ref => adms.idOf.get(ref)) } } } }));
  // Cross-project dependency: the SCADA integration test waits for the ADMS SCADA interface.
  const links = [...adms.links, ...scu.links, { id: String(state.next++), from: adms.idOf.get('3.2'), to: scu.idOf.get('1.4'), type: 'Blocks' }];
  return { issues: [...adms.issues, ...scu.issues, ...raid], links, next: state.next, projects: DEMO_PROJECTS };
}

/** Resource directory and portfolio for the local preview. */
export function demoOrg() {
  const role = { 'Ana Horvat': 'Project manager', 'Marko Babić': 'Test engineer', 'Ivana Kovač': 'Network engineer', 'Luka Novak': 'SCADA engineer', 'Petra Jurić': 'OMS consultant', 'Tomislav Perić': 'SCADA engineer' };
  const skills = { 'Ivana Kovač': [['Network model', 5], ['GIS', 4]], 'Luka Novak': [['SCADA', 5], ['ICCP', 4]], 'Tomislav Perić': [['SCADA', 3], ['RTU', 5]], 'Petra Jurić': [['OMS', 5]], 'Marko Babić': [['Testing', 4], ['SCADA', 2]], 'Ana Horvat': [['Planning', 5]] };
  const resources = DEMO_USERS.map((u, i) => ({ id: u.accountId, accountId: u.accountId, name: u.displayName, generic: false, role: role[u.displayName], team: i < 3 ? 'Delivery' : 'Integration', units: 100,
    skills: (skills[u.displayName] ?? []).map(([skill, level]) => ({ skill, level })), rates: [{ from: '2026-01-01', rate: 70 + i * 5 }, { from: '2027-01-01', rate: 75 + i * 5 }],
    absences: u.displayName === 'Ivana Kovač' ? [{ from: '2027-01-11', to: '2027-01-15', reason: 'Vacation' }] : [], billable: true }));
  resources.push({ id: 'g:protection', accountId: null, name: 'Protection engineer (to hire)', generic: true, role: 'Protection engineer', team: 'Delivery', units: 100, skills: [{ skill: 'Protection', level: 4 }], rates: [{ from: '2026-01-01', rate: 90 }], absences: [], billable: true });
  const portfolio = {
    nodes: [{ id: 'grid', name: 'Grid modernisation', kind: 'portfolio', parent: null, projects: [], priority: 800 }, { id: 'ot', name: 'OT systems', kind: 'program', parent: 'grid', projects: DEMO_PROJECTS.map(p => p.id), priority: 700 }],
    objectives: [{ id: 'o1', name: 'Cut outage minutes by 20% in 2027', keyResults: [{ name: 'ADMS live in two regions', target: 2, current: 0 }], projects: [DEMO_PROJECT] }, { id: 'o2', name: 'Retire legacy SCADA front-ends', keyResults: [{ name: 'Front-ends migrated', target: 12, current: 3 }], projects: ['10001'] }],
    criteria: [{ id: 'value', name: 'Business value', weight: 40, higherIsBetter: true }, { id: 'fit', name: 'Strategic fit', weight: 30, higherIsBetter: true }, { id: 'risk', name: 'Delivery risk', weight: 30, higherIsBetter: false }],
    scores: { [DEMO_PROJECT]: { value: 9, fit: 9, risk: 6 }, 10001: { value: 6, fit: 7, risk: 3 } },
    demand: [{ id: 'd1', name: 'DER management pilot', status: 'proposed', start: '2027-03-01', months: 6, value: 400000, cost: 250000, risk: 3, roles: [{ role: 'SCADA engineer', fte: 1 }, { role: 'Network engineer', fte: 0.5 }] }],
    scenarios: []
  };
  // People shared with SCADA Upgrade: Ivana is booked there half-time in January (you asked, Marko approved); ADMS asks for Petra,
  // and Marko asks for Luka in December, when SCADA Upgrade already takes him (approving it warns).
  const booking = (id, resource, project, from, to, units, status, note, by = 'u1', decided = {}) => ({ id, resource, project, from, to, units, note, by, at: '2026-11-20T09:00:00.000Z', status, ...decided });
  const bookings = [booking('demo-b1', 'u3', 'SCU', '2027-01-04', '2027-01-29', 50, 'approved', 'Network model for the SCADA front-ends', 'u1', { decidedBy: 'u2', decidedAt: '2026-11-21T10:00:00.000Z' }),
    booking('demo-b2', 'u5', 'ADMS', '2027-01-04', '2027-02-26', 50, 'requested', 'OMS configuration support'),
    booking('demo-b3', 'u4', 'ADMS', '2026-12-14', '2026-12-31', 50, 'requested', 'SCADA interface build', 'u2')];
  return { resources, portfolio, bookings, settings: { managers: ['u1'], finance: ['u1'], portfolio: ['u1'] } };
}

/**
 * The ADMS demo without Jira ids, for loading it into a real project: the people as generic resources (they are not Jira users there),
 * an outline for importCommand() whose tasks also carry their gate, and risks that name the tasks they threaten.
 */
export function demoOutline() {
  const rid = name => 'g:demo-' + userId(name), nameOf = new Map(ROWS.map(r => [r[0], r[2]])), links = [];
  const tasks = ROWS.map(([ref, level, name, days, status, assignee, deps = '']) => {
    for (const d of deps.split(',').filter(Boolean)) { const [, from, type = 'FS', lag = '0'] = /^([\d.]+)(FS|SS|FF|SF)?([+-]\d+)?$/.exec(d); links.push({ from, to: ref, type, lag: Number(lag) * D }); }
    return { ref, level: level + 1, name, duration: (days ?? 0) * D, milestone: days === 0, progress: status === 'Done' ? 100 : status === 'In Progress' ? 40 : 0, ...details(name, days, assignee, rid) };
  });
  for (const [ref, , , , , , , extra] of ROWS) if (extra?.deadline) tasks.find(t => t.ref === ref).deadline = extra.deadline;
  return {
    tasks, links,
    resources: demoOrg().resources.map(r => (r.generic ? r : { ...r, id: 'g:demo-' + r.id, accountId: null, generic: true })),
    risks: RAID.map(([label, name, , r]) => ({ kind: RAID_LABELS[label], name, raid: { ...r, tasks: (r.tasks ?? []).map(ref => nameOf.get(ref)) } }))
  };
}

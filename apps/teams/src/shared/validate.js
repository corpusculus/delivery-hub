// Validates and rebuilds settings from untrusted input. Unknown fields are dropped.
import { UserError, leaveMode, LEAVE_REASONS } from './model.js';
import { DEFAULT_CRITICAL_PRIORITIES, WORK_STREAMS } from './recommend.js';

const fail = msg => { throw new UserError(msg); };
const str = (v, max, label, required = true) => {
  const s = String(v ?? '').trim();
  if (required && !s) fail(label + ' is required.');
  if (s.length > max) fail(label + ' must be at most ' + max + ' characters.');
  return s;
};
const num = (v, min, max, label, int = false) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) fail(label + ' must be ' + (int ? 'a whole number ' : '') + 'between ' + min + ' and ' + max + '.');
  return n;
};
const idx = (v, list, label, nullable = false) => {
  if (nullable && (v === null || v === '' || v === undefined)) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n >= list.length) fail(label + ' is not valid.');
  return n;
};
const isoDate = (v, label) => {
  if (!v) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail(label + ' must be a date.');
  return v;
};
const issueKey = (v, label) => {
  const k = String(v ?? '').trim().toUpperCase();
  return /^([A-Z][A-Z0-9_]*-\d+)?$/.test(k) ? k : fail(label + ' must be an issue key like ADMIN-12.');
};
const arr = (v, max, label) => {
  if (!Array.isArray(v)) fail(label + ' must be a list.');
  if (v.length > max) fail('At most ' + max + ' ' + label.toLowerCase() + ' are supported.');
  return v;
};

/** prev = currently stored settings. Lists are append-only because plans reference entries by position. */
export function validateSettings(input, prev) {
  const s = input || {};
  const gi = s.general || {};
  const workdayHours = num(gi.workdayHours, 1, 24, 'Hours per workday', true);
  const slotHours = num(gi.slotHours, 1, workdayHours, 'Minimum slot', true);
  if (workdayHours % slotHours) fail('Hours per workday must be a multiple of the minimum slot.');
  const planStart = isoDate(gi.planStart, 'Planning start') || fail('Planning start is required.');
  if (new Date(planStart + 'T00:00:00Z').getUTCDay() !== 1) fail('Planning start must be a Monday.');
  // Stored plan positions count from it, so moving it would shift every planned date and time off.
  if (prev && !prev.demo && prev.general?.planStart && planStart !== prev.general.planStart) fail('Planning start cannot be changed once the team is live: it would move every planned date.');
  const estimatePercentile = num(gi.estimatePercentile, 1, 99, 'Estimate percentile', true);
  const general = {
    workdayHours, slotHours, planStart, estimatePercentile,
    dayStartHour: num(gi.dayStartHour, 0, 23, 'Day start hour', true),
    bufferPercentile: num(gi.bufferPercentile, estimatePercentile, 99, 'Buffer percentile', true),
    minSamples: num(gi.minSamples, 1, 50, 'Minimum history samples', true),
    historyMonths: num(gi.historyMonths, 1, 60, 'History window', true),
    blockLinkType: str(gi.blockLinkType ?? 'Blocks', 60, 'Dependency link type'),
    memberLeave: leaveMode(gi), // who changes a member's time off: 'off', 'request' or 'free'
    startStatus: str(gi.startStatus, 60, 'Status when work starts', false), // Jira status names; empty = leave the status alone
    doneStatus: str(gi.doneStatus, 60, 'Status when work finishes', false),
    notifyChanges: !!gi.notifyChanges, // comment on Jira issues whose planned owner or finish changes
    internalIssue: issueKey(gi.internalIssue, 'Internal work issue'),
    // Time off taken is logged as work on these issues, by reason ('none' = no reason given, and the fallback).
    absenceToJira: !!gi.absenceToJira,
    absenceIssues: Object.fromEntries(['none', ...LEAVE_REASONS].map(r => [r, issueKey(gi.absenceIssues?.[r], 'Time off issue for ' + (r === 'none' ? 'no reason' : r))]).filter(([, k]) => k)),
    ignoredWorkTypes: str(gi.ignoredWorkTypes, 500, 'Ignored work types', false), // Jira work types that hold records, not work
    criticalPriorities: str(gi.criticalPriorities ?? DEFAULT_CRITICAL_PRIORITIES, 200, 'Critical Jira priorities', false),
    // Monthly capacity: healthy up to the target; a project's monthly load without logged hours uses the default.
    targetUtilization: num(gi.targetUtilization ?? 85, 50, 100, 'Target utilization', true),
    // Meetings and other time nobody plans, per week; the planner keeps it free as reserved time.
    overheadHours: num(gi.overheadHours ?? 0, 0, 5 * workdayHours, 'Overhead hours per week'),
    loadDefault: num(gi.loadDefault ?? 40, 0, 2000, 'Default monthly load'),
    // Other Jira projects whose open issues assigned to team members count as load (not planned by Delivery Hub Teams).
    loadProjects: [...new Set(String(gi.loadProjects ?? '').split(',').map(k => k.trim().toUpperCase()).filter(Boolean))].map(k => (/^[A-Z][A-Z0-9_]{0,19}$/.test(k) ? k : fail('Other Jira projects: ' + k + ' is not a project key.'))).slice(0, 50).join(', '),
    storyPointsField: /^[a-zA-Z0-9_]{0,40}$/.test(gi.storyPointsField ?? '') ? (gi.storyPointsField ?? '') : fail('Story points field must look like customfield_10016.'),
    teamDateField: /^(customfield_\d{1,10})?$/.test(gi.teamDateField ?? '') ? (gi.teamDateField ?? '') : fail('Team date field must look like customfield_10050.')
  };
  const systems = arr(s.systems, 50, 'Systems').map((x, i) => str(x, 40, 'System ' + (i + 1)));
  const sizes = arr(s.sizes, 10, 'Size levels').map((z, i) => ({ id: str(z.id, 8, 'Size code ' + (i + 1)), name: str(z.name, 30, 'Size name ' + (i + 1)), multiplier: num(z.multiplier, 0.1, 10, 'Size multiplier') }));
  const sizeIds = new Set(sizes.map(z => z.id));
  if (sizeIds.size !== sizes.length) fail('Size codes must be unique.');
  const defaultSize = sizeIds.has(s.defaultSize) ? s.defaultSize : fail('Choose a default size.');
  const factors = arr(s.factors, 30, 'Complexity factors').map((f, i) => ({
    id: str(f.id, 40, 'Factor id'), name: str(f.name, 40, 'Factor ' + (i + 1)), multiplier: num(f.multiplier, 0.1, 10, 'Factor multiplier'), label: str(f.label, 60, 'Factor label', false),
    // Switched on by an issue's value in a Jira field, e.g. the production systems of a System field.
    field: /^(customfield_\d{1,10})?$/.test(f.field ?? '') ? f.field ?? '' : fail((f.name || 'Factor ' + (i + 1)) + ': choose a Jira field.'), fieldValues: str(f.fieldValues, 500, (f.name || 'Factor') + ' field values', false),
    noFriday: !!f.noFriday // production work: never planned on a Friday
  }));
  const factorIds = new Set(factors.map(f => f.id));
  if (factorIds.size !== factors.length) fail('Complexity factor ids must be unique.');
  const types = arr(s.types, 100, 'Task types').map((t, i) => {
    const label = 'Task type ' + (i + 1), source = ['relay', 'jira-estimate', 'story-points'].includes(t.source) ? t.source : fail(label + ': choose where the duration comes from.');
    return {
      name: str(t.name, 60, label + ' name'), system: idx(t.system, systems, label + ' system'),
      baseHours: num(t.baseHours, 0.5, 2000, label + ' base hours'), bufferHours: num(t.bufferHours, 0, 2000, label + ' buffer hours'),
      source, hoursPerPoint: num(t.hoursPerPoint ?? 4, 0.25, 200, label + ' hours per point'),
      workStream: WORK_STREAMS.some(([value]) => value === (t.workStream ?? '')) ? t.workStream ?? '' : fail(label + ': choose a kind of work.'),
      issueTypes: str(t.issueTypes, 200, label + ' issue types', false), components: str(t.components, 200, label + ' components', false),
      labels: str(t.labels, 200, label + ' labels', false),
      field: /^(customfield_\d{1,10})?$/.test(t.field ?? '') ? t.field ?? '' : fail(label + ': choose a Jira field.'), fieldValues: str(t.fieldValues, 200, label + ' field values', false),
      archived: !!t.archived
    };
  });
  const people = arr(s.people, 100, 'People').map((p, i) => ({
    name: str(p.name, 60, 'Person ' + (i + 1) + ' name'), role: str(p.role, 60, 'Job title', false),
    access: ['member', 'team', 'pm'].includes(p.access) ? p.access : fail('Choose a role for ' + p.name + '.'),
    skills: [...new Set(arr(p.skills || [], 50, 'Skills').map(x => idx(x, systems, 'Skill')))],
    accountId: p.accountId ? (/^[\w:-]{1,128}$/.test(p.accountId) ? p.accountId : fail(p.name + ': the Jira account is not valid.')) : null, // goes into JQL
    days: (() => { const d = [...new Set(arr(p.days ?? [0, 1, 2, 3, 4], 5, 'Working days').map(x => Number(x)))].filter(x => Number.isInteger(x) && x >= 0 && x <= 4).sort(); return p.archived || d.length ? d : fail(p.name + ' needs at least one working day.'); })(),
    hoursPerDay: (h => (h % slotHours ? fail(p.name + ': hours per day must be a multiple of the minimum slot (' + slotHours + 'h).') : h))(num(p.hoursPerDay ?? workdayHours, slotHours, workdayHours, p.name + ': hours per day')),
    pmProjects: [...new Set(arr(p.pmProjects || [], 200, 'PM projects').map(x => Number(x)))].filter(x => Number.isInteger(x) && x >= 0 && x < (s.projects?.length ?? 0)),
    archived: !!p.archived
  }));
  const accounts = people.map(p => p.accountId).filter(Boolean);
  if (new Set(accounts).size !== accounts.length) fail('Each Jira user can be added only once.');
  const projects = arr(s.projects, 200, 'Projects').map((p, i) => {
    const label = p.name || 'Project ' + (i + 1);
    const jiraKey = str(p.jiraKey, 20, label + ' Jira key', false).toUpperCase();
    if (jiraKey && !/^[A-Z][A-Z0-9_]{0,19}$/.test(jiraKey)) fail(label + ': Jira key is not valid.');
    const sizesIn = p.sizes || {};
    // Only projects with a Jira key are read, so custom JQL alone would never be.
    if (String(p.jql ?? '').trim() && !jiraKey) fail(label + ': enter the Jira project key too. Custom JQL is only read for projects with a Jira key.');
    return {
      name: str(p.name, 60, 'Project ' + (i + 1) + ' name'), jiraKey, components: str(p.components, 200, label + ' values to match', false), splitType: str(p.splitType, 60, label + ' work type to split', false), splitField: /^(customfield_\d{1,10})?$/.test(p.splitField ?? '') ? p.splitField ?? '' : fail(label + ': choose a Jira field to split by.'), jql: str(p.jql, 1000, label + ' JQL', false),
      due: isoDate(p.due, label + ' due date'), lead: idx(p.lead, people, label + ' lead', true), back: idx(p.back, people, label + ' backup', true),
      sizes: Object.fromEntries(Object.entries(sizesIn).filter(([k, v]) => systems[k] !== undefined && sizeIds.has(v))),
      factors: [...new Set(arr(p.factors || [], 30, 'Factors'))].filter(f => factorIds.has(f)),
      // Standing monthly load (support work): off, measured from logged hours, or a fixed number of hours.
      load: ['auto', 'fixed'].includes(p.load) ? p.load : 'off', loadHours: num(p.loadHours ?? 0, 0, 2000, label + ' monthly hours'),
      archived: !!p.archived
    };
  });
  const typeOnly = projects.find(p => p.splitType && !p.components.trim());
  if (typeOnly) fail(typeOnly.name + ': choose the values it takes from ' + typeOnly.splitType + ' issues, or clear the work type.');
  // A Jira project shared by several planning projects: only one of them may take the rest (no values to match).
  const takesRest = projects.filter(p => p.jiraKey && !p.archived && !p.components.trim()).map(p => p.jiraKey);
  const twice = takesRest.find((k, i) => takesRest.indexOf(k) !== i);
  if (twice) fail(twice + ' is connected to several planning projects. Give each the components or field values it takes; one may stay empty to take the rest.');
  const demo = !!s.demo;
  if (prev && prev.demo === demo) {
    for (const [k, label] of [['systems', 'systems'], ['types', 'task types'], ['people', 'people'], ['projects', 'projects']])
      if ((prev[k]?.length ?? 0) > ({ systems, types, people, projects })[k].length) fail('Entries in ' + label + ' cannot be deleted. Archive them instead.');
  }
  const holidays = [...new Set(arr(s.holidays ?? [], 300, 'Holidays').map(d => isoDate(d, 'Holiday') || fail('Holiday needs a date.')))].sort();
  // Other tools (e.g. Bugzilla) a script copies into Jira: issues with the label come from it; the sync issue carries the script's last run.
  const sources = arr(s.sources ?? [], 10, 'Other tools').map((x, i) => {
    const label = str(x?.label, 60, 'Label of tool ' + (i + 1), false).toLowerCase(); // empty for a tool that makes releases, not issues (JFrog)
    if (label && !/^[\w-]+$/.test(label)) fail('Label of tool ' + (i + 1) + ' may only hold letters, digits, - and _.');
    return { name: str(x?.name, 40, 'Name of tool ' + (i + 1)), label, issue: issueKey(x?.issue, 'Sync issue of tool ' + (i + 1)), every: num(x?.every ?? 15, 1, 1440, 'Sync interval of tool ' + (i + 1), true) };
  });
  return { demo, general, systems, types, sizes, defaultSize, factors, holidays, people, projects, sources };
}

/** App managers: Jira users (account ids) and Jira groups (names) with a Jira administrator's rights in Delivery Hub Teams. */
export function validateManagers(input) {
  const m = input || {};
  const users = arr(m.users ?? [], 50, 'App managers').map(u => ({
    accountId: typeof u?.accountId === 'string' && /^[\w:-]{1,128}$/.test(u.accountId) ? u.accountId : fail('An app manager’s Jira account is not valid.'),
    name: str(u.name, 60, 'App manager name')
  }));
  if (new Set(users.map(u => u.accountId)).size !== users.length) fail('Each Jira user can be added only once.');
  const groups = [...new Set(arr(m.groups ?? [], 50, 'App manager groups').map(g => str(g, 100, 'Group name')))];
  return { users, groups };
}

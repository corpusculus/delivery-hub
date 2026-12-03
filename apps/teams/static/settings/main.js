// Delivery Hub Teams settings (Jira admin page): planning units, task types, estimation, people, projects and Jira mapping.
import { estimate, multiplier, toSlots } from '../../src/shared/estimate.js';
import { call, isLocal, session } from '../common/backend.js';
import { $, esc, options, modal } from '../common/ui.js';
import { rulesHtml } from '../common/rules.js';
import { leaveMode, LEAVE_REASONS } from '../../src/shared/model.js';
import { workTypeOf, assignWorkType, ignored, fallbackType } from '../../src/shared/jira-map.js';
import { LOAD_MONTHS } from '../../src/shared/capacity.js';
import { DEFAULT_CRITICAL_PRIORITIES, WORK_STREAMS } from '../../src/shared/recommend.js';
import './settings.css';

// Inside the planner page (#settings, for team managers) the header and dialog are the planner's and stay put; on its own (Jira admin page) it draws the whole frame.
const embedded = location.hash === '#settings';
try { session.team ??= sessionStorage.getItem('relay.team') ?? undefined; } catch {} // ??=: the other side of this page (planner or settings) may have picked a team already
const page = '<div class="savebar"><span class="grow" id="status" role="status"></span><button id="discard" disabled>Discard changes</button><button class="primary" id="save" disabled>Save settings</button></div>' +
  '<div id="settingsView"><p class="empty">Loading settings…</p></div>';
if (embedded) document.querySelector('main').insertAdjacentHTML('afterend', '<main id="settingsMain" class="settings">' + page + '</main>');
else {
  document.body.className = 'settings';
  document.body.innerHTML = '<header class="top"><div class="bar"><span class="logo" aria-hidden="true"><i></i><i></i><i></i></span><span class="brand">Delivery Hub Teams</span><span class="divider"></span><span class="workspace">Settings</span><select id="teamPick" aria-label="Team" hidden></select><button id="plannerLink" type="button" hidden>← Planner</button></div></header>' +
    '<main>' + page + '</main>' +
    '<dialog id="modal" aria-labelledby="dialogTitle"><div class="modalhead"><h2 id="dialogTitle"></h2><button class="close" id="close" aria-label="Close dialog">×</button></div><div id="body" class="content"></div></dialog>';
}

let more = false, found = null; // found: Jira users offered by Add people from your Jira projects
let teams = [], managers = { users: [], groups: [] }, saved, s, meta, dirty = false, tab = 'start', openCards = new Set(), jiraProjects = [], jiraFields = [], jiraWork = { list: [], failed: [] }, projectQuery = '', internal = { key: null, query: '', projects: null, issues: null }, search = { target: null, query: '', users: [] }, trial = { type: 0, p: 0, s: 0 };

const status = (text, error = false) => { $('status').textContent = text; $('status').className = 'grow ' + (error ? 'late' : 'sub'); };
// Save and Discard are only live while there is something to save.
const syncSave = () => { $('save').disabled = $('discard').disabled = !dirty; };
const markDirty = () => { dirty = true; syncSave(); status('Unsaved changes'); };

/** Jira projects to connect and custom fields to split by; live mode inside Jira only. */
async function loadJira() {
  if (s.demo || !meta.jira) return;
  [jiraProjects, jiraFields] = await Promise.all([call('jiraProjects').then(r => r.projects), call('jiraFields').then(r => r.fields), loadWorkTypes()]);
}
/** Work types of the connected Jira projects, including ones connected but not saved yet. */
async function loadWorkTypes() {
  const r = await call('jiraWorkTypes', { keys: s.projects.filter(p => p.jiraKey && !p.archived).map(p => p.jiraKey) });
  jiraWork = { list: r.workTypes, failed: r.failed };
}

async function load() {
  try {
    ({ teams, managers = { users: [], groups: [] } } = await call('listTeams')); // managers: admins only
    if (!teams.some(t => t.id === session.team)) session.team = teams[0].id;
    meta = await call('getSettings');
    saved = prep(meta.settings); s = structuredClone(saved); dirty = false;
    render(); status(meta.refreshedAt ? 'Jira refreshed ' + new Date(meta.refreshedAt).toLocaleString('en-GB') : '');
  } catch (e) { $('settingsView').innerHTML = '<div class="error-panel">' + esc(e.message) + '</div>'; return; }
  // Jira's project, field and work type lists fill in after the page shows, instead of holding it up.
  try { await loadJira(); render(); } catch (e) { status(e.message, true); }
}

/** Objects the form writes into by path, missing in settings saved by older versions. */
function prep(x) { x.general.absenceIssues ??= {}; x.sources ??= []; return x; }

// ---- small form helpers; data-path is a dotted path into the settings object ----
const text = (path, value, attrs = '') => '<input data-path="' + path + '" value="' + esc(value) + '" ' + attrs + '>';
const num = (path, value, attrs = '') => '<input type="number" data-path="' + path + '" data-num value="' + esc(value) + '" ' + attrs + '>';
const sel = (path, items, value, attrs = '') => '<select data-path="' + path + '" ' + attrs + '>' + options(items, value) + '</select>';
const bool = (path, value, label) => '<label><input type="checkbox" data-path="' + path + '" data-bool ' + (value ? 'checked' : '') + '> ' + label + '</label>';
// Every field is label / control / hint, so the CSS can line rows up regardless of text length.
const field = (label, input, hint = '', cls = '') => '<label class="field ' + cls + '"><span class="field-label">' + label + '</span>' + input + '<span class="hint">' + hint + '</span></label>';
// A field holding several controls (checkbox groups) must not be a <label>, or clicking its title toggles the first box.
const group = (label, inner, hint = '', cls = '') => '<div class="field ' + cls + '"><span class="field-label">' + label + '</span>' + inner + '<span class="hint">' + hint + '</span></div>';
/** A person, project or task type: a one-line summary until opened for editing. */
const card = (key, title, summary, head, body, archived) => openCards.has(key)
  ? '<div class="card' + (archived ? ' archived' : '') + '"><div class="card-head">' + head + '<button type="button" data-card="' + key + '">Done</button></div>' + body + '</div>'
  : '<div class="card' + (archived ? ' archived' : '') + '"><div class="card-row"><div class="card-sum"><b>' + esc(title) + '</b><span class="hint">' + esc(summary) + '</span></div><button type="button" data-card="' + key + '" aria-label="Edit ' + esc(title) + '">Edit</button></div></div>';
const TABS = [['start', 'Start'], ['people', 'People'], ['projects', 'Projects'], ['types', 'Task types'], ['estimation', 'Estimation'], ['calendar', 'Calendar'], ['time', 'Time off & internal'], ['tools', 'Other tools'], ['rules', 'Planning rules']];
const ROLE = { member: 'Team member', team: 'Team manager', pm: 'Project manager' }, WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const many = (path, list, chosen) => '<div class="checks">' + list.map(([v, l]) => '<label><input type="checkbox" data-toggle="' + path + '" value="' + esc(v) + '" ' + (chosen.map(String).includes(String(v)) ? 'checked' : '') + '>' + esc(l) + '</label>').join('') + '</div>';
const panel = (title, intro, body) => '<section class="panel"><div class="section-head"><div><h2>' + title + '</h2><p>' + intro + '</p></div></div><div class="content">' + body + '</div></section>';
// rows are arrays of cell HTML; data-label lets phones show each row as a labelled block.
const table = (heads, rows) => '<div class="scroll"><table class="data stack"><thead><tr>' + heads.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + rows.map(cells => '<tr>' + cells.map((c, k) => '<td data-label="' + esc(heads[k]) + '">' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
const fieldName = id => jiraFields.find(f => f.id === id)?.name ?? id;
const systemsList = () => s.systems.map((n, i) => [i, n]);
const peopleList = () => s.people.map((p, i) => [i, p.name + (p.archived ? ' (archived)' : '')]);

function setPath(path, value) {
  const keys = path.split('.'), last = keys.pop();
  const target = keys.reduce((o, k) => o[k], s);
  target[last] = value;
}
function getPath(path) { return path.split('.').reduce((o, k) => o[k], s); }

function render() {
  const g = s.general;
  // What Delivery Hub Teams reads from Jira is the Jira admins' to choose: the background refresh reads it with the app's own access.
  const lock = meta.jiraAdmin ? '' : ' readonly title="Only Jira administrators change this."', locked = meta.jiraAdmin ? '' : ' Only Jira administrators change this.';
  syncSave();
  $('plannerLink').hidden = !isLocal && !embedded;
  $('teamPick').hidden = teams.length < 2; $('teamPick').innerHTML = options(teams.map(t => [t.id, t.name]), session.team);
  const team = s.people.filter(p => !p.archived), linked = team.filter(p => p.accountId).length, connected = s.projects.filter(p => p.jiraKey && !p.archived).length;
  const step = (done, title, detail, action) => '<div class="step' + (done ? ' complete' : '') + '"><span class="step-mark" aria-hidden="true">' + (done ? '✓' : '') + '</span><div class="step-text"><b>' + title + '</b><span class="hint">' + detail + '</span></div>' + action + '</div>';
  const go = (k, label) => '<button type="button" data-tab="' + k + '">' + label + ' →</button>';
  const start = panel('Set up Delivery Hub Teams', s.demo ? 'You are looking at the fictional demo team. Start with Switch to live: adding your Jira users and connecting Jira projects become available after it. Until then People and Projects only hold the demo.' : 'Only your team, your projects and a refresh are needed. Everything else has defaults that work, under More settings.',
    step(!s.demo, 'Use live Jira data', s.demo ? 'Demo data is shown now.' : 'Delivery Hub Teams plans issues from your Jira projects.', (meta.admin ? '<button id="switchMode"' + (s.demo ? ' class="primary"' : '') + '>' + (s.demo ? 'Switch to live…' : 'Back to demo…') + '</button>' : '')) +
    // Demo data never ticks a step: it read as if setup were done and only Switch to live were left.
    step(!s.demo && team.length && linked === team.length, 'Add your team', s.demo ? 'After switching to live: add your Jira users, with roles, skills and working days.' : team.length + ' people, ' + linked + ' linked to Jira. Roles, skills and working days.', go('people', 'People')) +
    step(!s.demo && connected, 'Connect projects', s.demo ? 'After switching to live: connect your Jira projects, with lead, backup and project managers.' : connected + ' Jira projects connected. Lead, backup and project managers.', go('projects', 'Projects')) +
    step(!s.demo && s.types.some(t => !t.archived && (t.issueTypes || t.components || t.labels || t.fieldValues)), 'Check task types (optional)', 'How Jira issues become tasks. Issues no type matches are planned with the default type' + (s.demo ? '.' : ' · ' + (meta.unmappedTotal ?? 0) + ' issues need mapping.'), go('types', 'Task types')) +
    step(!s.demo && !!(g.internalIssue || g.absenceToJira), 'Time off and internal work (optional)', 'Where vacation, sick leave, training and internal work are logged in Jira, apart from customer work.', go('time', 'Time off')) +
    step(!s.demo && !!meta.refreshedAt, 'Refresh from Jira', meta.refreshedAt ? 'Last refreshed ' + new Date(meta.refreshedAt).toLocaleString('en-GB') + '. Then every 5 minutes automatically.' : s.demo ? 'Available after you switch to live Jira data.' : 'Reads the connected projects into the plan.', s.demo ? '' : '<button class="primary" id="refreshNow">↻ Refresh now</button>'));

  const dateFields = jiraFields.filter(f => f.type === 'date');
  const chosenDate = g.teamDateField ?? '';
  const dateChoices = [['', 'Choose a Jira date field…'], ...dateFields.map(f => [f.id, f.name + (f.name === 'Team date' ? ' (suggested)' : '')])];
  if (chosenDate && !dateFields.some(f => f.id === chosenDate)) dateChoices.push([chosenDate, chosenDate + ' (saved)']);
  const savedProjects = [...new Set(saved.projects.filter(p => !p.archived && p.jiraKey).map(p => p.jiraKey))];
  const dateSetup = panel('Agree dates with projects', 'Map the Jira Date picker field your teams use to confirm or propose a finish.', s.demo || !meta.jira
    ? '<p class="hint">The Jira field picker is available in live mode.</p>'
    : '<div class="grid-form">' + field('Team date field', sel('general.teamDateField', dateChoices, chosenDate, 'id="teamDatePick" data-rerender'),
      dateFields.length ? 'Choose the same field in Projects if your Jira site uses a custom name.' : 'If there is no Date picker field, ask a Jira administrator to add one to your issue screens.') +
      group('Check on one Jira issue', '<div class="link-row"><select id="teamDateProject" aria-label="Project to check">' + options(savedProjects.map(key => [key, key])) +
        '</select><button type="button" id="teamDateCheck"' + (!chosenDate || !savedProjects.length ? ' disabled' : '') + '>Check field</button></div><p id="teamDateResult" role="status"></p>',
      savedProjects.length ? 'Checks a recent open issue without changing it.' : 'Save a connected Jira project to run this check.') + '</div>');

  const general = panel('Calendar and time', 'Working hours and planning slots. The defaults suit most teams. Time off, public holidays and internal work are under Time off & internal.',
    '<div class="grid-form">' +
    field('Hours per workday', num('general.workdayHours', g.workdayHours, 'min="1" max="24" step="1"')) +
    field('Minimum slot (hours)', num('general.slotHours', g.slotHours, 'min="1" step="1"'), 'Must divide the workday. 4h = at most 2 tasks a day.') +
    field('Workday starts at', num('general.dayStartHour', g.dayStartHour, 'min="0" max="23" step="1"'), 'Used for slot labels only.') +
    field('Planning start (a Monday)', '<input type="date" data-path="general.planStart" value="' + esc(g.planStart) + '"' + (s.demo ? '' : ' disabled') + '>', 'Week 1 of the calendar. Workdays are Monday–Friday.' + (s.demo ? '' : ' Set when the team went live; it cannot change, as planned dates count from it.')) +
    '</div>');

  const capacityPanel = panel('Monthly capacity', 'The Capacity page compares each person’s working hours per month with planned work, other Jira work and monthly support loads.',
    '<div class="grid-form">' +
    field('Target utilization (%)', num('general.targetUtilization', g.targetUtilization ?? 85, 'min="50" max="100" step="1"'), 'Healthy is 50% up to this; above it is stretched. Monthly loads are given out up to it.') +
    field('Overhead (hours per week)', num('general.overheadHours', g.overheadHours ?? 0, 'min="0" max="' + 5 * g.workdayHours + '" step="1"'), 'Meetings and other time nobody plans. Kept free every week as Reserved time, Fridays first, with each person’s other Jira work and monthly loads.') +
    field('Default monthly load (hours)', num('general.loadDefault', g.loadDefault ?? 40, 'min="0" max="2000" step="1"'), 'For a project measured from logged hours that has none yet.') +
    field('Other Jira projects', text('general.loadProjects', g.loadProjects ?? '', 'placeholder="e.g. OPS, SEC"' + lock), 'Keys, comma-separated. Their open issues assigned to the team count as load, up to the due date. Delivery Hub Teams does not plan them.' + locked, 'full') +
    '</div>');

  const estimation = panel('Estimation', 'How Delivery Hub Teams sizes a task. History wins when there is enough of it; otherwise the type default is scaled by system size and complexity.',
    '<div class="grid-form">' +
    field('Estimate percentile', num('general.estimatePercentile', g.estimatePercentile, 'min="1" max="99"'), 'P70: 70% of similar tasks finished within the estimate.') +
    field('Buffer up to percentile', num('general.bufferPercentile', g.bufferPercentile, 'min="1" max="99"'), 'Buffer = P' + g.bufferPercentile + ' − P' + g.estimatePercentile + ' of history.') +
    field('Minimum finished tasks', num('general.minSamples', g.minSamples, 'min="1" max="50"'), 'Needed before history is used.') +
    field('History window (months)', num('general.historyMonths', g.historyMonths, 'min="1" max="60"')) +
    field('Story points field', text('general.storyPointsField', g.storyPointsField, 'placeholder="customfield_10016"'), 'Jira field id, for types that use story points.') +
    field('Dependency link type', text('general.blockLinkType', g.blockLinkType ?? 'Blocks'), 'Jira link that makes one issue wait for another.') +
    group('History from Jira', s.demo ? '<p class="hint">Available in live mode.</p>' : '<div class="checks"><button id="importHistory" type="button">Import finished issues</button></div>', s.demo ? '' : meta.completed.filter(c => c.source === 'jira').length + ' records from Jira time logs') +
    '</div><h3>System size levels</h3>' +
    table(['Code', 'Name', 'Multiplier', 'Default'], s.sizes.map((z, i) => [text('sizes.' + i + '.id', z.id, 'maxlength="8"'), text('sizes.' + i + '.name', z.name), num('sizes.' + i + '.multiplier', z.multiplier, 'step="0.05" min="0.1" max="10"'), '<input type="radio" name="defaultSize" aria-label="Default size" data-default-size="' + esc(z.id) + '" ' + (s.defaultSize === z.id ? 'checked' : '') + '>'])) +
    '<button data-add="size">＋ Add size level</button><h3>Complexity factors</h3>' +
    table(['Factor', 'Multiplier', 'Jira label', 'Jira field', 'Field values', 'No Fridays'], s.factors.map((f, i) => [text('factors.' + i + '.name', f.name), num('factors.' + i + '.multiplier', f.multiplier, 'step="0.05" min="0.1" max="10"'), text('factors.' + i + '.label', f.label, 'placeholder="optional, e.g. vpn"'),
      sel('factors.' + i + '.field', [['', 'None'], ...jiraFields.map(x => [x.id, x.name]), ...(f.field && !jiraFields.some(x => x.id === f.field) ? [[f.field, f.field]] : [])], f.field ?? '', 'aria-label="Jira field for ' + esc(f.name) + '" data-rerender'),
      f.field ? text('factors.' + i + '.fieldValues', f.fieldValues ?? '', 'placeholder="e.g. Alpha, Gamma" aria-label="' + esc(fieldName(f.field)) + ' values"') : '', bool('factors.' + i + '.noFriday', f.noFriday, 'Production')])) +
    '<button data-add="factor">＋ Add complexity factor</button><p class="hint">Turn factors on per project below, or per issue: with the Jira label, or when the issue has one of the values in the Jira field (for example the production systems of a System field). Tick <b>No Fridays</b> for production work: it is never planned on a Friday.</p>');

  const systems = panel('Systems', 'The skills a task needs. A Jira component with the same name sets the system of an issue.',
    '<div class="grid-form">' + s.systems.map((n, i) => field('System ' + (i + 1), text('systems.' + i, n))).join('') + '</div><button data-add="system">＋ Add system</button>');

  const sources = [['relay', 'Delivery Hub Teams (history / size)'], ['jira-estimate', 'Jira estimate'], ['story-points', 'Story points']];
  const types = panel('Task types', 'Each type has a default effort and buffer, where its duration comes from, and the rules that match Jira issues to it. The first matching type wins. A type without rules is only used for tasks added in Delivery Hub Teams.',
    s.types.map((t, i) => card('types:' + i, t.name, [s.systems[t.system], t.baseHours + 'h + ' + t.bufferHours + 'h buffer', Object.fromEntries(sources)[t.source], [t.issueTypes, t.components, t.labels, t.field && t.fieldValues && fieldName(t.field) + ': ' + t.fieldValues].filter(Boolean).join(' / ') || 'no Jira rules', t.archived && 'archived'].filter(Boolean).join(' · '),
      text('types.' + i + '.name', t.name, 'aria-label="Task type name"') + bool('types.' + i + '.archived', t.archived, 'Archived'), '<div class="grid-form">' +
      field('System', sel('types.' + i + '.system', systemsList(), t.system, 'data-num')) +
      field('Kind of work', sel('types.' + i + '.workStream', WORK_STREAMS, t.workStream ?? ''), 'Used for recommendations. By default, Jira Bug and Incident issues are troubleshooting and other tasks are project work.') +
      field('Base hours', num('types.' + i + '.baseHours', t.baseHours, 'min="0.5" step="0.5"')) +
      field('Buffer hours', num('types.' + i + '.bufferHours', t.bufferHours, 'min="0" step="0.5"')) +
      field('Duration from', sel('types.' + i + '.source', sources, t.source, 'data-rerender')) +
      field('Hours per story point', num('types.' + i + '.hoursPerPoint', t.hoursPerPoint, 'min="0.25" step="0.25"' + (t.source === 'story-points' ? '' : ' disabled')), t.source === 'story-points' ? '' : 'Only for story points') +
      field('Jira work types', text('types.' + i + '.issueTypes', t.issueTypes, 'placeholder="Task, Story"'), 'Comma-separated, as named in Jira (formerly issue types)') +
      field('Components', text('types.' + i + '.components', t.components, 'placeholder="any"'), 'Empty = any') +
      field('Labels', text('types.' + i + '.labels', t.labels, 'placeholder="any"'), 'Empty = any') +
      field('Jira field', sel('types.' + i + '.field', [['', 'None'], ...jiraFields.map(f => [f.id, f.name]), ...(t.field && !jiraFields.some(f => f.id === t.field) ? [[t.field, t.field]] : [])], t.field ?? '', 'data-rerender'), 'Tells apart tasks of one work type, e.g. a Task type field.') +
      (t.field ? field(fieldName(t.field) + ' values', text('types.' + i + '.fieldValues', t.fieldValues ?? '', 'placeholder="e.g. Installation"'), 'Comma-separated. Empty = any.') : '') +
      '</div>', t.archived)).join('') +
    '<button data-add="type">＋ Add task type</button>' +
    '<div class="grid-form">' + field('Critical Jira priorities', text('general.criticalPriorities', g.criticalPriorities ?? DEFAULT_CRITICAL_PRIORITIES, 'maxlength="200"'),
      'Comma-separated priority names that flag a troubleshooting task for immediate review. Leave blank to turn off critical ticket recommendations.') + '</div>' + tryIt());

  // The fallback type is offered only as the default: giving it a work type would give it a rule, and it would stop being the fallback.
  const fallback = fallbackType(s.types);
  const typeChoices = [[-1, fallback < 0 ? 'Not planned (Needs mapping)' : 'Default: ' + s.types[fallback].name], ...s.types.map((t, i) => [i, t.name]).filter(([i]) => !s.types[i].archived && i !== fallback), ['new', '＋ New task type'], ['ignore', 'Ignore: records, not work']];
  const workTypes = s.demo ? '' : panel('Jira work types', 'The work types your connected Jira projects use, and the task type each is planned as. This fills in each task type’s Jira work types. ' + (fallback < 0 ? 'Issues of a work type that is not planned show under Needs mapping' : 'Issues no task type matches are planned as ' + esc(s.types[fallback].name) + ', the first task type without rules') + '; ignored ones (records kept in Jira, such as installer details) are left out entirely.',
    (jiraWork.list.length ? table(['Jira work type', 'Used in', 'Planned as'], jiraWork.list.map(w => [esc(w.name), esc(w.projects.join(', ')), '<select data-worktype="' + esc(w.name) + '" aria-label="Plan ' + esc(w.name) + ' as">' + options(typeChoices, ignored(s, w.name) ? 'ignore' : workTypeOf(s.types, w.name)) + '</select>'])) : '<p class="hint">' + (meta.jira ? 'Connect a Jira project first, then read its work types.' : 'Available when Delivery Hub Teams runs inside Jira.') + '</p>') +
    (jiraWork.failed.length ? '<p class="hint">Jira did not show the work types of ' + esc(jiraWork.failed.join(', ')) + '. Check the project key and your access to it.</p>' : '') +
    (meta.jira ? '<button type="button" id="readWorkTypes">↻ Read work types from Jira</button>' : ''));

  const people = panel('People', s.demo ? 'The fictional demo team. Switch to live mode to add your Jira users and set who is who.' : 'Team members are Jira users. Role decides what they can see and change. Skills decide which systems they can cover.',
    (!s.demo ? '<div class="queue-tools"><span class="field-label">Add a Jira user</span>' + finder('new') + '</div>' : '<button data-add="person">＋ Add person</button>') +
    (s.demo || !meta.jira ? '' : found ? '<div class="checks">' + (found.length ? found.map((u, k) => '<label><input type="checkbox" name="found" value="' + k + '" checked> ' + esc(u.name) + '</label>').join('') : '<p class="hint">Everyone assigned in your Jira projects is already on the team.</p>') + '</div><button type="button" class="primary" id="addFound"' + (found.length ? '' : ' hidden') + '>Add selected</button> <button type="button" id="cancelFound">Cancel</button>'
      : '<button type="button" id="findAssignees">＋ Add people from your Jira projects</button> <span class="hint">Everyone assigned to open or recent issues in the connected projects, as team members.</span>') +
    s.people.map((p, i) => card('people:' + i, p.name, [ROLE[p.access], p.skills.map(k => s.systems[k]).join(', ') || 'no skills', !s.demo && (p.accountId ? 'linked to Jira' : 'not linked to Jira'), (p.days ?? [0, 1, 2, 3, 4]).length < 5 && WEEK.filter((_, k) => (p.days ?? []).includes(k)).join(', '), (p.hoursPerDay ?? s.general.workdayHours) < s.general.workdayHours && p.hoursPerDay + 'h a day', p.access === 'pm' && (p.pmProjects ?? []).length + ' projects', p.archived && 'archived'].filter(Boolean).join(' · '),
      text('people.' + i + '.name', p.name, 'aria-label="Name"') + bool('people.' + i + '.archived', p.archived, 'Archived') + (i < saved.people.length ? '<button type="button" data-forget="' + i + '">Remove personal data…</button>' : ''), '<div class="grid-form">' +
      field('Job title', text('people.' + i + '.role', p.role)) +
      field('Role in Delivery Hub Teams', sel('people.' + i + '.access', [['member', 'Team member'], ['team', 'Team manager'], ['pm', 'Project manager']], p.access, 'data-rerender')) +
      group('Jira user', s.demo ? '<p class="hint">Available in live mode.</p>' : p.accountId ? '<div class="link-row"><span class="linked">✓ Linked</span><button type="button" data-unlink="' + i + '">Unlink</button></div>' : finder(String(i)), s.demo ? '' : p.accountId ? 'Signs in to Delivery Hub Teams as this person.' : 'Not linked: cannot open the planner.') +
      field('Hours per day', num('people.' + i + '.hoursPerDay', p.hoursPerDay ?? s.general.workdayHours, 'min="' + s.general.slotHours + '" max="' + s.general.workdayHours + '" step="' + s.general.slotHours + '"'), 'Part-time: fewer hours a day.') +
      group('Works on', many('people.' + i + '.days', [[0, 'Mon'], [1, 'Tue'], [2, 'Wed'], [3, 'Thu'], [4, 'Fri']], p.days ?? [0, 1, 2, 3, 4])) +
      group('Skills', many('people.' + i + '.skills', systemsList(), p.skills), '', 'full') +
      (p.access === 'pm' ? group('Projects they manage', many('people.' + i + '.pmProjects', s.projects.map((x, j) => [j, x.name]), p.pmProjects), '', 'full') : '') +
      '</div>', p.archived)).join(''));

  const pmsOf = i => s.people.filter(x => x.access === 'pm' && !x.archived && (x.pmProjects ?? []).includes(i)).map(x => x.name).join(', ');
  const sharing = k => s.projects.filter(x => x.jiraKey === k && !x.archived).length > 1;
  // Which issues of its Jira project a planning project takes, in words.
  const takes = p => p.jql ? 'Custom JQL' : !p.jiraKey ? '—' : !p.components ? (sharing(p.jiraKey) ? 'The rest' : 'All issues')
    : (p.splitType ? p.splitType + ' issues with ' : '') + (p.splitField ? fieldName(p.splitField) : 'component') + ' ' + p.components;
  const overview = s.projects.map((p, i) => ({ p, i })).filter(({ p }) => !p.archived).sort((a, b) => (a.p.jiraKey || '~').localeCompare(b.p.jiraKey || '~') || a.p.name.localeCompare(b.p.name));
  const projects = panel('Projects', 'Each planning project maps to a Jira project, or to part of it when several planning projects share one Jira project: split by component or by a Jira field such as a Project field. The lead and backup cover the systems in their skills. Set the size of each system and the complexity that applies.',
    (overview.length ? '<h3>Overview</h3>' + table(['Jira project', 'planning project', 'Takes', 'Lead', 'Backup', 'Project managers'], overview.map(({ p, i }) => [esc(p.jiraKey || '—'), esc(p.name), esc(takes(p)), esc(s.people[p.lead]?.name ?? 'none'), esc(s.people[p.back]?.name ?? '—'), esc(pmsOf(i) || '—')])) + '<h3>Edit projects</h3>' : '') +
    (!s.demo && meta.jiraAdmin ? '<div class="queue-tools"><span class="field-label">Connect a Jira project</span><div class="link-row"><input id="projectQuery" placeholder="Project name or key" autocomplete="off" value="' + esc(projectQuery) + '"><button type="button" id="projectFind">Find</button>' + sel('', [['', jiraProjects.length ? 'Choose…' : projectQuery ? 'No Jira projects found' : 'No Jira projects visible'], ...jiraProjects.map(j => [j.key, j.name + ' (' + j.key + ')' + (s.projects.some(p => p.jiraKey === j.key) ? ' · connected, add again to split by component' : '')])], '', 'id="jiraPick" aria-label="Jira project"') + '<button id="jiraAdd" class="primary">Connect</button></div></div>' : '<button data-add="project">＋ Add project</button>') +
    s.projects.map((p, i) => {
      const pms = s.people.map((x, j) => [x, j]).filter(([x]) => x.access === 'pm' && !x.archived);
      const covered = [...new Set([...(s.people[p.lead]?.skills ?? []), ...(s.people[p.back]?.skills ?? [])])];
      const pmNames = pmsOf(i), workTypes = jiraWork.list.filter(w => w.projects.includes(p.jiraKey)).map(w => w.name);
      return card('projects:' + i, p.name, [p.jiraKey ? p.jiraKey + ' · ' + takes(p) : s.demo ? null : 'no Jira key', 'lead ' + (s.people[p.lead]?.name ?? 'none'), p.back != null && 'backup ' + s.people[p.back]?.name, pmNames && 'PM ' + pmNames, p.due && 'due ' + p.due, p.load === 'auto' && 'measured monthly load', p.load === 'fixed' && (p.loadHours ?? 0) + 'h a month', p.archived && 'archived'].filter(Boolean).join(' · '),
        text('projects.' + i + '.name', p.name, 'aria-label="Project name"') + bool('projects.' + i + '.archived', p.archived, 'Archived'), '<div class="grid-form">' +
        field('Jira project key', text('projects.' + i + '.jiraKey', p.jiraKey, 'placeholder="e.g. PILOT"' + lock), locked) +
        field('Split by', sel('projects.' + i + '.splitField', [['', 'Components'], ...jiraFields.map(f => [f.id, f.name]), ...(p.splitField && !jiraFields.some(f => f.id === p.splitField) ? [[p.splitField, p.splitField]] : [])], p.splitField ?? '', 'data-rerender'), 'When several planning projects share this Jira project: the Jira field that tells them apart.') +
        field((p.splitField ? fieldName(p.splitField) : 'Jira components') + ' (optional)', text('projects.' + i + '.components', p.components ?? '', 'placeholder="e.g. Acme, Acme portal"'), 'Its issues with one of these values, comma-separated. Leave empty for all issues, or the rest.') +
        (p.jiraKey ? field('Only for work type', sel('projects.' + i + '.splitType', [['', 'Every work type'], ...workTypes.map(w => [w, w]), ...(p.splitType && !workTypes.includes(p.splitType) ? [[p.splitType, p.splitType]] : [])], p.splitType ?? ''), 'When the field exists on one work type only. Other work types go to the project that takes the rest, or under Needs mapping; list record-only work types as ignored under Task types.') : '') +
        field('Due date', '<input type="date" data-path="projects.' + i + '.due" value="' + esc(p.due) + '">') +
        field('Lead', sel('projects.' + i + '.lead', [['', 'None'], ...peopleList()], p.lead, 'data-num data-rerender')) +
        field('Backup', sel('projects.' + i + '.back', [['', 'None'], ...peopleList()], p.back, 'data-num data-rerender')) +
        field('Monthly load', sel('projects.' + i + '.load', [['off', 'None: plan its issues only'], ['auto', 'Measured: ' + LOAD_MONTHS + '-month average of logged hours'], ['fixed', 'Fixed hours a month']], p.load ?? 'off', 'data-rerender'), 'Standing support work for the Capacity page. Goes to the lead, then the backup.') +
        (p.load === 'fixed' ? field('Hours a month', num('projects.' + i + '.loadHours', p.loadHours ?? 0, 'min="0" max="2000" step="1"')) : '') +
        field('Custom JQL (optional)', text('projects.' + i + '.jql', p.jql, 'placeholder="project = &quot;' + esc(p.jiraKey || 'KEY') + '&quot; AND statusCategory != Done ORDER BY Rank ASC"' + lock), 'Leave empty for all open issues in the project.' + locked, 'full') +
        (covered.length ? covered.map(sy => field('Size · ' + esc(s.systems[sy]), sel('projects.' + i + '.sizes.' + sy, s.sizes.map(z => [z.id, z.name + ' ×' + z.multiplier]), p.sizes[sy] ?? s.defaultSize))).join('') : group('System size', '<p class="hint">Choose a lead or backup with skills first.</p>', '', 'full')) +
        group('Project managers', pms.length ? '<div class="checks">' + pms.map(([x, j]) => '<label><input type="checkbox" data-pm-of="' + i + '" value="' + j + '" ' + ((x.pmProjects ?? []).includes(i) ? 'checked' : '') + '>' + esc(x.name) + '</label>').join('') + '</div>' : '<p class="hint">Set someone’s role to Project manager under People first.</p>', 'They see this project’s outlook, calendar and report.', 'full') +
        group('Complexity', many('projects.' + i + '.factors', s.factors.map(f => [f.id, f.name + ' ×' + f.multiplier]), p.factors), '', 'full') +
        '</div>', p.archived);
    }).join(''));

  const jiraUpdates = panel('Jira updates', 'What Delivery Hub Teams writes to Jira on its own. Works in live mode, with the Jira permissions of the person making the change.',
    '<div class="grid-form">' +
    field('Status when work starts', text('general.startStatus', g.startStatus ?? '', 'placeholder="e.g. In Progress"'), 'Jira status name. Empty: Delivery Hub Teams leaves the status alone.') +
    field('Status when work finishes', text('general.doneStatus', g.doneStatus ?? '', 'placeholder="e.g. Done"'), 'Used when someone records the finish.') +
    group('Tell people about plan changes', '<div class="checks">' + bool('general.notifyChanges', g.notifyChanges, 'Comment on a Jira issue when its planned owner changes or its finish moves later') + '</div>', 'The comment mentions the new and previous owner, so Jira notifies them. At most 20 issues per change.', 'full') +
    '</div>');
  const teamPanel = panel('Teams', 'Each team has its own people, projects, plan and settings. People open the teams they are on.',
    '<div class="grid-form">' + field('This team’s name', '<div class="link-row"><input id="teamName" maxlength="60" value="' + esc(teams.find(t => t.id === session.team)?.name ?? '') + '"><button type="button" id="teamRename">Rename</button></div>') +
    field('Add a team', '<div class="link-row"><input id="teamNew" maxlength="60" placeholder="Team name"><button type="button" id="teamAdd">Add team</button></div>', 'A new team starts with the demo data. Switch it to live under Set up Delivery Hub Teams.') + '</div>');
  const chip = (label, key) => '<span class="chip">' + esc(label) + '<button type="button" data-rm-manager="' + key + '" aria-label="Remove ' + esc(label) + '">×</button></span>';
  const managersPanel = panel('App managers', 'Jira users and groups with the same rights in Delivery Hub Teams as Jira administrators, in every team: settings, people and team managers, and this list. Jira administrators always have them. Saved as soon as you add or remove one.',
    '<div class="checks">' + (managers.users.map((u, i) => chip(u.name, 'users.' + i)).join('') + managers.groups.map((g, i) => chip('Group: ' + g, 'groups.' + i)).join('') || '<span class="hint">None: only Jira administrators.</span>') + '</div>' +
    '<div class="grid-form">' + group('Add a Jira user', finder('manager')) + field('Add a Jira group', '<div class="link-row"><input id="managerGroup" maxlength="100" placeholder="Group name, as in Jira"><button type="button" id="managerGroupAdd">Add group</button></div>', 'Everyone in the group.') + '</div>');
  const unmapped = s.demo ? '' : panel('Needs mapping', 'Jira issues from the last refresh that Delivery Hub Teams could not plan. Fix a task type rule, a component, or a project contact, then refresh.',
    meta.unmapped.length ? (meta.unmappedTotal > meta.unmapped.length ? '<p class="hint">Showing ' + meta.unmapped.length + ' of ' + meta.unmappedTotal + '.</p>' : '') + table(['Issue', 'Project', 'Reason'], meta.unmapped.map(u => ['<b>' + esc(u.key) + '</b> ' + esc(u.summary), esc(u.project), esc(u.reason)])) : '<p class="empty">Nothing to map.</p>');

  const sections = { start: start + dateSetup + unmapped + jiraUpdates + (meta.admin ? teamPanel + managersPanel : ''), people, projects, types: workTypes + types + systems, estimation, calendar: general + capacityPanel, time: timePanel(lock, locked), tools: toolsPanel(lock, locked), rules: rulesHtml(s, !s.demo && meta.jira) };
  $('settingsView').innerHTML = '<nav class="section-tabs" aria-label="Settings sections">' + TABS.filter(([k], i) => i < 3 || more || k === tab).map(([k, l]) => '<button type="button" class="tab' + (k === tab ? ' active' : '') + '" data-tab="' + k + '" aria-current="' + (k === tab ? 'page' : 'false') + '">' + l + '</button>').join('') + '<button type="button" class="tab" id="moreTabs" aria-expanded="' + more + '">' + (more ? 'Fewer settings' : 'More settings…') + '</button></nav>' + sections[tab];
}

// ---- Time off & internal: time that is not charged to customers ----
const KINDS = [
  ['internalIssue', 'Internal work', 'Working, not for a customer: meetings, admin, internal improvements. Members log it as “Internal” in their timesheet.'],
  ['absenceIssues.Vacation', 'Vacation', 'Annual leave.'],
  ['absenceIssues.Sick leave', 'Sick leave', 'Health data: restrict who can browse this project in Jira, or leave it empty so it goes on “Everything else” and Jira never shows the reason.'],
  ['absenceIssues.Personal', 'Personal', 'Personal leave, appointments.'],
  ['absenceIssues.Training', 'Training', 'Courses, certifications, conferences: away from customer work, still paid time.'],
  ['absenceIssues.Other', 'Other', 'Any other time away.'],
  ['absenceIssues.none', 'Everything else', 'Time off without a reason, and any kind above left empty.']
];
/** The Jira project the time-off and internal issues are in: chosen here, else read from the keys already set. */
const internalKey = () => internal.key ?? [s.general.internalIssue, ...Object.values(s.general.absenceIssues ?? {})].find(Boolean)?.split('-')[0] ?? '';
async function loadInternalIssues() {
  internal.issues = null;
  if (!internalKey()) return render();
  try { internal.issues = (await call('jiraIssues', { project: internalKey() })).issues; } catch (e) { internal.issues = []; status(e.message, true); }
  render();
}
function timePanel(lock, locked) {
  const g = s.general, live = !s.demo && meta.jira, pick = live && meta.jiraAdmin, key = internalKey();
  const absences = Object.entries(g.absenceIssues ?? {}).filter(([, v]) => v).length, connected = s.projects.filter(p => p.jiraKey && !p.archived);
  const bucket = (cls, title, what, where) => '<div class="bucket ' + cls + '"><b>' + title + '</b><span>' + what + '</span><small>→ ' + where + '</small></div>';
  const overview = '<div class="buckets">' +
    bucket('b-work', 'Customer work', 'Planned by Delivery Hub Teams, charged to customers.', s.demo ? 'the demo projects' : connected.length ? 'Projects: ' + esc(connected.map(p => p.jiraKey).filter((k, i, a) => a.indexOf(k) === i).join(', ')) : 'no project connected yet') +
    bucket('b-internal', 'Internal work', 'Working, but not for a customer.', g.internalIssue ? esc(g.internalIssue) : 'not set') +
    bucket('b-away', 'Time off', 'Not working: the plan moves work around it.', g.absenceToJira ? (absences ? absences + ' Jira issue' + (absences === 1 ? '' : 's') : 'no issue chosen yet') : 'kept in Delivery Hub Teams only') +
    bucket('b-holiday', 'Public holidays', 'Nobody works; nothing is logged.', (s.holidays ?? []).length + ' day' + ((s.holidays ?? []).length === 1 ? '' : 's') + ' set below') + '</div>';
  // Step 1: the internal Jira project. It is named here, never connected under Projects: connected projects are planned as customer work.
  const plannedToo = key && connected.some(p => p.jiraKey === key);
  const projectList = internal.projects ?? jiraProjects;
  const step1 = '<div class="time-step"><span class="time-n">1</span><div><b>Internal Jira project</b><p class="hint">One Jira project for everything that is not customer work, e.g. <b>INT</b>, with one open issue per kind (Time off, Sick leave, Training, Internal work…). Do <b>not</b> connect it under Projects: Delivery Hub Teams only logs time on its issues and never plans them. Everyone on the team needs <i>Browse projects</i> and <i>Work on issues</i> in it.</p>' +
    (pick ? '<div class="link-row"><input id="internalQuery" placeholder="Find a project by name or key" autocomplete="off" value="' + esc(internal.query) + '"><button type="button" id="internalFind">Find</button><select id="internalPick" aria-label="Internal Jira project">' + options([['', projectList.length ? 'Choose…' : 'No Jira projects found'], ...projectList.map(j => [j.key, j.name + ' (' + j.key + ')'])].concat(key && !projectList.some(j => j.key === key) ? [[key, key]] : []), key) + '</select></div>' : '<p>' + (key ? '<b>' + esc(key) + '</b>' : '<span class="hint">Not chosen.</span>') + (live ? '' : ' <span class="hint">Choosing it from Jira works in live mode inside Jira; type the issue keys below meanwhile.</span>') + '</p>') +
    (plannedToo ? '<p class="late">⚠ ' + esc(key) + ' is also connected under Projects, so its issues are planned as work. Remove it there.</p>' : '') + '</div></div>';
  // Step 2: which issue each kind of time goes on.
  const issues = internal.issues ?? [];
  const control = path => {
    const v = getPath('general.' + path) ?? '';
    if (!pick || !internal.issues) return text('general.' + path, v, 'placeholder="e.g. ' + (key || 'INT') + '-1"' + lock);
    return sel('general.' + path, [['', '— Not in Jira'], ...issues.map(i => [i.key, i.key + ' · ' + i.summary])].concat(v && !issues.some(i => i.key === v) ? [[v, v + ' (not open in ' + key + ')']] : []), v);
  };
  const row = ([path, name, help]) => '<tr><td><b>' + name + '</b><span class="hint">' + help + '</span></td><td class="arrow" aria-hidden="true">→</td><td>' + control(path) + '</td></tr>';
  const step2 = '<div class="time-step"><span class="time-n">2</span><div><b>Where each kind of time is logged</b><p class="hint">Time is logged as the person’s own Jira work log on that issue, so customer projects stay clean: billable is simply what is logged on customer projects.' + locked + '</p>' +
    (pick && internal.issues && !issues.length ? '<p class="late">' + esc(key) + ' has no open issues. Create one per kind in Jira, then <button type="button" id="internalReload" class="link">reload</button>.</p>' : '') +
    (pick && internal.issues == null && key ? '<p class="hint">Reading issues of ' + esc(key) + '…</p>' : '') +
    '<table class="time-map"><tbody>' + row(KINDS[0]) +
    '<tr><td colspan="3" class="time-toggle">' + bool('general.absenceToJira', g.absenceToJira, '<b>Log time off in Jira too</b> — members record time off they have taken from their timesheet, as work logs on the issues below') + '</td></tr>' +
    (g.absenceToJira ? KINDS.slice(1).map(row).join('') : '<tr><td colspan="3" class="hint">Off: time off stays in Delivery Hub Teams only (it still frees the plan).</td></tr>') + '</tbody></table>' +
    (pick && internal.issues ? '<p class="hint"><button type="button" id="internalReload" class="link">Reload issues of ' + esc(key) + '</button></p>' : '') + '</div></div>';
  const step3 = '<div class="time-step"><span class="time-n">3</span><div><b>Who enters time off</b>' + sel('general.memberLeave', [['off', 'Only the team manager'], ['request', 'Members request, the team manager approves (recommended)'], ['free', 'Members change it freely']], leaveMode(g)) + '<p class="hint">Members add, move and remove their time off from My calendar. The team manager can always change anyone’s.</p></div></div>';
  const step4 = '<div class="time-step"><span class="time-n">4</span><div><b>Public holidays</b><div class="holiday-editor"><div class="link-row"><input type="date" id="holidayNew" aria-label="Holiday date"><button type="button" id="holidayAdd">Add holiday</button></div><div class="checks">' + (s.holidays ?? []).map((d, i) => '<span class="chip">' + esc(d) + '<button type="button" data-rm-holiday="' + i + '" aria-label="Remove ' + esc(d) + '">×</button></span>').join('') + '</div></div><p class="hint">Nobody is planned on these days and nobody logs time for them.</p></div></div>';
  return panel('Time that is not charged to customers', 'Four kinds of time, and where each one goes. Recurring personal time (e.g. Friday learning) is private time in the planner: it reserves the hours and only its owner sees the label.', overview + step1 + step2 + step3 + step4);
}

// ---- Other tools: Bugzilla, another Jira… copied into Jira Cloud by a script (docs/SYNC.md) ----
function toolsPanel(lock, locked) {
  const state = x => {
    const r = (meta.sync ?? []).find(y => y.issue === x.issue && y.name === x.name);
    if (!r) return '<span class="hint">No run read yet. Save, then refresh from Jira.</span>';
    if (r.problem) return '<span class="late">✗ ' + esc(r.problem) + '</span>';
    const late = Date.now() - Date.parse(r.at) > 2 * r.every * 60000;
    return '<span class="' + (late || r.errors ? 'late' : 'linked') + '">' + (late || r.errors ? '✗' : '✓') + ' Last run ' + new Date(r.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + (late ? ' · late' : '') + ' · ' + r.created + ' new, ' + r.updated + ' updated, ' + r.closed + ' closed' + (r.errors ? ', ' + r.errors + ' errors' : '') + '</span>';
  };
  const row = (x, i) => '<div class="card"><div class="grid-form">' +
    field('Tool', text('sources.' + i + '.name', x.name, 'placeholder="e.g. Bugzilla"')) +
    field('Label on its Jira issues', text('sources.' + i + '.label', x.label, 'placeholder="e.g. from-bugzilla"'), 'The script puts it on every issue it copies; issues without a tool’s label were created in Jira. Leave empty for JFrog: it makes releases, not issues.') +
    field('Sync issue', text('sources.' + i + '.issue', x.issue, 'placeholder="e.g. INT-9"' + lock), 'The script records each run on this Jira issue.' + locked) +
    field('Runs every (minutes)', num('sources.' + i + '.every', x.every, 'min="1" max="1440" step="1"'), 'Late after twice this without a run.') +
    '</div><div class="link-row">' + state(x) + '<span class="grow"></span><button type="button" data-rm-source="' + i + '">Remove</button></div></div>';
  return panel('Other tools', 'Tasks and releases from other tools reach Delivery Hub Teams through Jira. Your sync script copies Bugzilla or Jira Server tickets into a connected Jira project with the tool’s label, turns JFrog release artifacts into Jira versions, and records each run on a sync issue. Delivery Hub Teams shows where each task comes from, lists the releases, and warns when a sync is late. The script template and setup are in docs/SYNC.md.',
    '<div class="flowline"><span>Bugzilla / Jira Server</span><i>→ sync script →</i><span>Jira Cloud project<small>issue + label</small></span><i>→</i><span>Delivery Hub Teams<small>badge, filter, sync status</small></span></div>' +
    '<div class="flowline"><span>JFrog<small>release artifacts</small></span><i>→ sync script →</i><span>Jira versions<small>name, date, JFrog link</small></span><i>→</i><span>Delivery Hub Teams<small>Releases page, project outlook</small></span></div>' +
    (s.sources.length ? s.sources.map(row).join('') : '<p class="empty">No other tools yet.</p>') + '<button type="button" data-add-source>＋ Add a tool</button>') + examplesPanel();
}

/**
 * The Jira calls a sync script makes, as copyable examples filled in with this team's settings where Delivery Hub Teams knows them.
 * They match what scripts/sync.mjs sends, so a home-made script and Delivery Hub Teams agree.
 */
function examplesPanel() {
  const key = s.projects.find(p => p.jiraKey && !p.archived)?.jiraKey || 'CLD', issue = key + '-210';
  const tool = (match, label, sync) => { const x = s.sources.find(x => match.test(x.name)); return { label: x?.label || label, sync: x?.issue || sync }; };
  const bz = tool(/bugzilla/i, 'from-bugzilla', 'INT-9'), srv = tool(/server/i, 'from-jira-server', 'INT-10'), jf = tool(/jfrog/i, '', 'INT-11');
  const doc = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const run = sync => ['Record the run', 'At the end of every run, even when nothing changed. Delivery Hub Teams reads it every 5 minutes and shows it under Sync from other tools; no run for twice the interval shows as late.', 'PUT', '/rest/api/3/issue/' + sync + '/properties/relay.sync', { at: '2026-11-29T10:42:00Z', created: 3, updated: 5, closed: 1, conflicts: 0, errors: 0, note: '' }];
  const tickets = (name, label, id, title, url) => [
    ['Find what you copied before', 'Start of each run: every Jira issue with the label, with the original ticket’s id (the hidden property relay.original). Match them to the tickets by that id, so nothing is created twice. Page with nextPageToken.', 'POST', '/rest/api/3/search/jql', { jql: 'labels = "' + label + '"', fields: ['summary', 'status', 'resolutiondate', 'fixVersions'], properties: ['relay.original'], maxResults: 100 }],
    ['Copy a new ticket', 'An open ticket with no Jira issue yet. The label tells Delivery Hub Teams where it comes from.', 'POST', '/rest/api/3/issue', { fields: { project: { key }, issuetype: { name: 'Task' }, summary: title, labels: [label], description: doc('From ' + name + ': ' + url) }, properties: [{ key: 'relay.original', value: { id } }] }],
    ['Link back to the original', 'Right after creating it. The same globalId updates the link instead of adding a second one.', 'POST', '/rest/api/3/issue/' + issue + '/remotelink', { globalId: label + ':' + id, object: { url, title: 'Open in ' + name + ' (' + id + ')' } }],
    ['Keep the title current', 'The title changed in ' + name + '. Only the title: assignee, estimate, dates and work logs belong to Jira.', 'PUT', '/rest/api/3/issue/' + issue, { fields: { summary: title + ' (renamed)' } }],
    ['Close it in Jira', 'Closed in ' + name + '. First GET /rest/api/3/issue/' + issue + '/transitions and take the one whose to.statusCategory.key is "done".', 'POST', '/rest/api/3/issue/' + issue + '/transitions', { transition: { id: '31' } }],
    run(name === 'Bugzilla' ? bz.sync : srv.sync)
  ];
  const groups = [
    ['🐞', 'Bugzilla tickets → Jira tasks', 'Label ' + bz.label + '; the bug number is kept on the issue (relay.original) and in its link.', tickets('Bugzilla', bz.label, '4512', 'Login fails on Safari', 'https://bugzilla.yourcompany/show_bug.cgi?id=4512')],
    ['🔁', 'Jira Server tickets → Jira tasks', 'Label ' + srv.label + '; the Jira Server key is kept on the issue (relay.original) and in its link.', tickets('Jira Server', srv.label, 'SRV-881', 'Export report times out', 'https://jira.yourcompany/browse/SRV-881')],
    ['📦', 'JFrog releases → Jira versions', 'One version per release artifact; the description is just its JFrog link.', [
      ['Read the versions you have', 'Start of each run, per Jira project: match releases by name.', 'GET', '/rest/api/3/project/' + key + '/versions', null],
      ['Create the release', 'A new release artifact. projectId comes from GET /rest/api/3/project/' + key + ' (its id). The sync account needs Administer projects.', 'POST', '/rest/api/3/version', { name: 'Portal 2.4.1', projectId: 10001, released: true, releaseDate: '2026-11-27', description: 'https://jfrog.yourcompany/artifactory/releases-local/portal/2.4.1/' }],
      ['Mark a planned release as released', 'A version someone planned in Jira that is now out. Its id comes from the list above.', 'PUT', '/rest/api/3/version/10234', { released: true, releaseDate: '2026-11-27', description: 'https://jfrog.yourcompany/artifactory/releases-local/portal/2.4.1/' }],
      ['Put a task in the release (optional)', 'A Bugzilla ticket fixed in this release that has a Jira task in the same project.', 'PUT', '/rest/api/3/issue/' + issue, { update: { fixVersions: [{ add: { name: 'Portal 2.4.1' } }] } }],
      run(jf.sync)
    ]]
  ];
  const step = ([title, when, method, path, body], n) => {
    const text = method + ' ' + path + (body ? '\n' + JSON.stringify(body, null, 2) : '');
    return '<div class="ex-step"><div class="ex-head"><span class="time-n">' + (n + 1) + '</span><div><b>' + esc(title) + '</b><span class="hint">' + esc(when) + '</span></div><button type="button" data-copy="' + esc(text) + '">Copy</button></div><div class="ex-call"><span class="ex-m ex-' + method.toLowerCase() + '">' + method + '</span><code>' + esc(path) + '</code></div>' + (body ? '<pre class="ex-body">' + esc(JSON.stringify(body, null, 2)) + '</pre>' : '') + '</div>';
  };
  return panel('Examples for your script', 'The Jira calls a sync script makes, in order, filled in with your settings. Every call goes to your site (https://your-site.atlassian.net) with the headers <code>Authorization: Basic base64(email:api-token)</code> and <code>Content-Type: application/json</code>. The template scripts/sync.mjs already makes all of these calls, and scripts/check-jira.mjs tests them against your Jira.',
    groups.map(([icon, title, sub, steps]) => '<details class="ex-group"><summary><span class="rs-icon" aria-hidden="true">' + icon + '</span><span><b>' + title + '</b><span class="hint">' + esc(sub) + '</span></span></summary>' + steps.map(step).join('') + '</details>').join(''));
}

/** Live estimate preview so admins can see what the numbers produce before saving. */
function tryIt() {
  return '<h3>Try an estimate</h3><div class="grid-form">' +
    field('Task type', '<select data-trial="type">' + options(s.types.map((t, i) => [i, t.name]), trial.type) + '</select>') +
    field('Project', '<select data-trial="p">' + options(s.projects.map((p, i) => [i, p.name]), trial.p) + '</select>') +
    field('System', '<select data-trial="s">' + options(systemsList(), trial.s) + '</select>') +
    '</div><div class="result" id="trialResult">' + trialResult() + '</div>';
}
function trialResult() {
  const valid = s.types[trial.type] && s.projects[trial.p] && s.systems[trial.s] !== undefined;
  let result = 'Choose a type, project and system.';
  if (valid) {
    try {
      const e = estimate(s, { type: trial.type, p: trial.p, s: trial.s }, meta.completed, meta.today), slot = s.general.slotHours;
      const m = multiplier(s, trial.p, trial.s);
      result = '<b>' + toSlots(e.hours, slot) * slot + 'h + ' + toSlots(e.buffer, slot) * slot + 'h buffer</b> (raw ' + e.hours.toFixed(1) + 'h + ' + e.buffer.toFixed(1) + 'h, rounded up to ' + slot + 'h slots)<br><span class="sub">' + esc(e.source) + ' · size × complexity = ' + m.value.toFixed(2) + '</span>';
    } catch (err) { result = esc(err.message); }
  }
  return result;
}

/** Jira user search box; `target` is 'new' (add a person), 'manager' (add an app manager) or a person index (link that person). */
function finder(target) {
  const hit = search.target === target;
  return '<div class="link-row"><input id="find-' + target + '" placeholder="Name or email" autocomplete="off" value="' + esc(hit ? search.query : '') + '"><button type="button" data-find="' + target + '">Find</button>' +
    (hit && search.users.length ? '<select id="pick-' + target + '" aria-label="Jira user">' + options(search.users.map((u, k) => [k, u.name]), 0) + '</select><button type="button" class="primary" data-pick="' + target + '">' + (/^\d+$/.test(target) ? 'Link' : 'Add') + '</button>' : '') + '</div>';
}

const blank = {
  size: () => ({ id: 'S' + (s.sizes.length + 1), name: 'New size', multiplier: 1 }),
  factor: () => ({ id: 'f' + crypto.randomUUID().slice(0, 8), name: 'New factor', multiplier: 1.1, label: '', field: '', fieldValues: '', noFriday: false }),
  system: () => 'New system',
  type: () => ({ name: 'New task type', system: 0, baseHours: 8, bufferHours: 4, source: 'relay', hoursPerPoint: 4, issueTypes: '', components: '', labels: '', field: '', fieldValues: '', archived: false }),
  person: () => ({ name: 'New person', role: '', access: 'member', skills: [], accountId: null, pmProjects: [], archived: false, days: [0, 1, 2, 3, 4], hoursPerDay: s.general.workdayHours }),
  project: () => ({ name: 'New project', jiraKey: '', components: '', splitType: '', splitField: '', jql: '', due: '', lead: null, back: null, sizes: {}, factors: [], load: 'off', loadHours: 0, archived: false })
};
const listOf = { size: 'sizes', factor: 'factors', system: 'systems', type: 'types', person: 'people', project: 'projects' };

document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.trial !== undefined) return;
  if (t.dataset.path) {
    const v = t.dataset.bool !== undefined ? t.checked : t.dataset.num !== undefined ? (t.value === '' ? null : Number(t.value)) : t.value;
    setPath(t.dataset.path, v); markDirty();
    if (t.dataset.rerender !== undefined || t.type === 'checkbox') render();
    else if ($('trialResult')) $('trialResult').innerHTML = trialResult();
  }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.trial) { trial[t.dataset.trial] = Number(t.value); render(); return; }
  if (t.dataset.toggle) {
    const list = getPath(t.dataset.toggle), v = /^\d+$/.test(t.value) ? Number(t.value) : t.value;
    setPath(t.dataset.toggle, t.checked ? [...new Set([...list, v])] : list.filter(x => x !== v)); markDirty(); render();
  }
  if (t.dataset.pmOf !== undefined) {
    const proj = Number(t.dataset.pmOf), person = s.people[Number(t.value)];
    person.pmProjects = t.checked ? [...new Set([...(person.pmProjects ?? []), proj])] : (person.pmProjects ?? []).filter(x => x !== proj);
    markDirty(); render();
  }
  if (t.dataset.worktype !== undefined) {
    // A new type is named after the Jira work type and opened, to choose its system and hours.
    const name = t.dataset.worktype, rest = (s.general.ignoredWorkTypes || '').split(',').map(x => x.trim()).filter(x => x && x.toLowerCase() !== name.toLowerCase());
    s.general.ignoredWorkTypes = [...rest, ...(t.value === 'ignore' ? [name] : [])].join(', ');
    let to = t.value === 'ignore' ? -1 : Number(t.value);
    if (t.value === 'new') { s.types.push({ ...blank.type(), name: t.dataset.worktype.slice(0, 60) }); to = s.types.length - 1; openCards.add('types:' + to); }
    s.types = assignWorkType(s.types, t.dataset.worktype, to); markDirty(); render();
  }
  if (t.dataset.defaultSize) { s.defaultSize = t.dataset.defaultSize; markDirty(); }
  if (t.id === 'internalPick') { internal.key = t.value; loadInternalIssues(); }
  if (t.tagName === 'SELECT' && t.dataset.path && t.dataset.rerender === undefined) render(); // keep estimate preview current
});
// Enter in a search box runs its Find button.
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !e.target.id) return;
  const find = e.target.id === 'projectQuery' ? $('projectFind') : e.target.id === 'internalQuery' ? $('internalFind') : e.target.id.startsWith('find-') ? document.querySelector('[data-find="' + e.target.id.slice(5) + '"]') : null;
  if (find) { e.preventDefault(); find.click(); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-dismiss')) $('modal').close();
  if (b.dataset.tab) { tab = b.dataset.tab; render(); window.scrollTo(0, 0); if (tab === 'time' && !s.demo && meta.jira && meta.jiraAdmin && internal.issues == null) loadInternalIssues(); }
  if (b.id === 'internalFind') {
    internal.query = $('internalQuery').value.trim();
    try { internal.projects = (await call('jiraProjects', { query: internal.query })).projects; render(); if (!internal.projects.length) status('No Jira projects found for “' + internal.query + '”.', true); } catch (err) { status(err.message, true); }
  }
  if (b.id === 'internalReload') loadInternalIssues();
  // Jira's frame may block the clipboard: then select the example, so Ctrl+C (⌘C) copies it.
  if (b.dataset.copy) navigator.clipboard.writeText(b.dataset.copy).then(() => status('Copied.'), () => { const step = b.closest('.ex-step'); getSelection().selectAllChildren(step.querySelector('.ex-body') ?? step.querySelector('code')); status('Selected: press Ctrl+C (⌘C) to copy.'); });
  if (b.hasAttribute('data-add-source')) { s.sources.push({ name: '', label: '', issue: '', every: 15 }); markDirty(); render(); }
  if (b.dataset.rmSource !== undefined) { s.sources.splice(Number(b.dataset.rmSource), 1); markDirty(); render(); }
  if (b.dataset.card) { openCards.has(b.dataset.card) ? openCards.delete(b.dataset.card) : openCards.add(b.dataset.card); render(); }
  if (b.dataset.add) { const list = listOf[b.dataset.add]; s[list].push(blank[b.dataset.add]()); openCards.add(list + ':' + (s[list].length - 1)); markDirty(); render(); }
  if (b.id === 'switchMode') modal(s.demo ? 'Switch to live Jira data?' : 'Switch back to demo data?', '<p>' + (s.demo ? 'The demo team, projects and plan are removed. Your systems, task types, sizes and factors are kept. Then add your Jira users and connect Jira projects.' : 'The live plan and Delivery Hub Teams-only records (timesheets, private time, blockers) are removed and replaced with the demo. Jira itself is not changed.') + '</p><div class="actions"><button data-dismiss>Cancel</button><button class="primary" id="confirmSwitch">Switch</button></div>');
  if (b.id === 'confirmSwitch') { $('modal').close(); await run(() => call('saveSettings', { switchMode: true }), 'Mode switched.'); if (!s.demo && meta.jira) { await loadJira(); render(); } }
  if (b.id === 'teamDateCheck') {
    const result = $('teamDateResult');
    result.textContent = 'Checking Jira…';
    result.className = 'hint';
    b.disabled = true;
    try {
      const { issue } = await call('checkTeamDateField', { project: $('teamDateProject').value, field: $('teamDatePick').value });
      result.textContent = 'Team date is editable on ' + issue + '.';
    } catch (e) { result.textContent = e.message; result.className = 'late'; }
    finally { b.disabled = false; }
  }
  if (b.id === 'refreshNow') {
    if (dirty) return status('Save settings before refreshing.', true);
    status('Reading Jira…');
    try { await call('refresh'); await load(); status('Refreshed from Jira. ' + meta.unmapped.length + ' issues need mapping.'); } catch (err) { status(err.message, true); }
  }
  if (b.id === 'importHistory') {
    if (dirty) return status('Save settings before importing.', true);
    status('Reading finished issues from Jira…');
    try { const r = await call('importHistory'); await load(); status('Imported ' + r.imported + ' finished issues.'); } catch (err) { status(err.message, true); }
  }
  if (b.id === 'teamAdd' || b.id === 'teamRename') {
    if (dirty) return status('Save or discard your changes first.', true);
    try {
      const add = b.id === 'teamAdd', r = await call(add ? 'addTeam' : 'renameTeam', { name: $(add ? 'teamNew' : 'teamName').value });
      teams = r.teams;
      if (add) { session.team = teams.at(-1).id; tab = 'start'; await load(); status('Team added. You are now editing ' + teams.at(-1).name + '.'); } else { render(); status('Team renamed.'); }
    } catch (err) { status(err.message, true); }
  }
  if (b.id === 'save') await run(() => call('saveSettings', { settings: s }), 'Settings saved.');
  if (b.id === 'discard') { s = structuredClone(saved); dirty = false; render(); status('Changes discarded.'); }
  if (b.dataset.find !== undefined) {
    const target = b.dataset.find, query = $('find-' + target).value;
    try { search = { target, query, users: (await call('searchUsers', { query })).users }; render(); if (!search.users.length) status('No Jira users found for “' + query + '”.', true); } catch (err) { status(err.message, true); }
  }
  if (b.dataset.pick !== undefined) {
    const target = b.dataset.pick, u = search.users[Number($('pick-' + target).value)];
    if (!u) return;
    if (target === 'manager') return saveManagers({ ...managers, users: [...managers.users, { accountId: u.accountId, name: u.name }] }, u.name + ' is now an app manager.');
    const other = s.people.findIndex(p => p.accountId === u.accountId);
    if (other >= 0 && String(other) !== target) return status(u.name + ' is already linked to ' + s.people[other].name + '.', true);
    if (target === 'new') { s.people.push({ ...blank.person(), name: u.name, accountId: u.accountId }); openCards.add('people:' + (s.people.length - 1)); }
    else Object.assign(s.people[Number(target)], { accountId: u.accountId }, s.people[Number(target)].name === 'New person' ? { name: u.name } : {});
    search = { target: null, query: '', users: [] }; markDirty(); render();
  }
  if (b.id === 'holidayAdd') {
    const d = $('holidayNew').value;
    if (!d) return status('Choose a date first.', true);
    s.holidays = [...new Set([...(s.holidays ?? []), d])].sort(); markDirty(); render();
  }
  if (b.dataset.rmHoliday !== undefined) { s.holidays.splice(Number(b.dataset.rmHoliday), 1); markDirty(); render(); }
  if (b.dataset.forget !== undefined) {
    if (dirty) return status('Save or discard your changes first.', true);
    const i = Number(b.dataset.forget);
    modal('Remove ' + s.people[i].name + '’s personal data?', '<p>For someone who has left. Their name, Jira link, private time and absences are removed and they are archived. Work already recorded in the plan stays, without their name.' + (meta.jira ? ' Their Jira work logs stay in Jira; remove those in Jira if needed.' : '') + '</p><p>This cannot be undone.</p><div class="actions"><button data-dismiss>Cancel</button><button class="primary" data-forget-confirm="' + i + '">Remove personal data</button></div>');
  }
  if (b.dataset.forgetConfirm !== undefined) { $('modal').close(); await run(() => call('forgetPerson', { index: Number(b.dataset.forgetConfirm) }), 'Personal data removed.'); }
  if (b.dataset.unlink !== undefined) { s.people[Number(b.dataset.unlink)].accountId = null; markDirty(); render(); }
  if (b.id === 'managerGroupAdd') await saveManagers({ ...managers, groups: [...managers.groups, $('managerGroup').value] }, 'Group added.');
  if (b.dataset.rmManager) { const [k, i] = b.dataset.rmManager.split('.'); await saveManagers({ ...managers, [k]: managers[k].filter((_, j) => j !== Number(i)) }, 'Removed.'); }
  if (b.id === 'moreTabs') { more = !more; render(); }
  if (b.id === 'findAssignees') {
    try {
      const keys = s.projects.filter(p => p.jiraKey && !p.archived).map(p => p.jiraKey), { users } = await call('jiraAssignees', { keys });
      found = users.filter(u => !s.people.some(p => p.accountId === u.accountId)); render();
    } catch (err) { status(err.message, true); }
  }
  if (b.id === 'cancelFound') { found = null; render(); }
  if (b.id === 'addFound') {
    const picked = [...document.querySelectorAll('input[name=found]:checked')].map(c => found[Number(c.value)]);
    for (const u of picked) s.people.push({ ...blank.person(), name: u.name, accountId: u.accountId });
    found = null; markDirty(); render(); status('Added ' + picked.length + ' people as team members. Save to keep them.');
  }
  if (b.id === 'readWorkTypes') { try { await loadWorkTypes(); render(); status('Read ' + jiraWork.list.length + ' work types from Jira.'); } catch (err) { status(err.message, true); } }
  if (b.id === 'projectFind') {
    projectQuery = $('projectQuery').value.trim();
    try { jiraProjects = (await call('jiraProjects', { query: projectQuery })).projects; render(); if (!jiraProjects.length) status('No Jira projects found for “' + projectQuery + '”.', true); } catch (err) { status(err.message, true); }
  }
  if (b.id === 'jiraAdd') {
    const j = jiraProjects.find(x => x.key === $('jiraPick').value);
    if (j) { s.projects.push({ ...blank.project(), name: j.name, jiraKey: j.key }); openCards.add('projects:' + (s.projects.length - 1)); markDirty(); render(); }
  }
});
/** App managers are saved at once, apart from the team's settings. */
async function saveManagers(next, message) {
  try { managers = (await call('saveManagers', { managers: next, base: managers })).managers; search = { target: null, query: '', users: [] }; render(); status(message); }
  catch (err) { if (err.code === 'stale') { ({ managers } = await call('listTeams')); render(); } status(err.message, true); }
}
async function run(fn, message) {
  try { meta = await fn(); saved = prep(meta.settings); s = structuredClone(saved); dirty = false; render(); status(message); }
  catch (err) { status(err.message, true); }
}
$('close').onclick = () => $('modal').close();
$('teamPick').onchange = async () => {
  if (embedded && location.hash !== '#settings') return; // the planner is showing: the shared picker is its to handle
  if (dirty) { $('teamPick').value = session.team; return status('Save or discard your changes first.', true); }
  session.team = $('teamPick').value; openCards.clear(); found = null; await load();
};
$('plannerLink').onclick = () => {
  if (!embedded) return void (location.href = '../planner/');
  // No reload, so unsaved changes would stay behind unseen.
  if (dirty) return status('Save or discard your changes first.', true);
  location.hash = '';
};
// Opened again from the planner: show fresh data, unless there are unsaved changes to keep.
addEventListener('hashchange', () => { if (embedded && location.hash === '#settings' && !dirty) load(); });
window.addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });

load();

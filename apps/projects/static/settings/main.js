// Project settings page: calendar, scope and the Jira fields the plan is written to. Project admins only (checked by the backend).
import { call } from '../common/backend.js';
import { $, esc, options, toast } from '../common/ui.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const hours = m => Math.round(m / 6) / 10;
const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

async function load() {
  const { settings: s, canAdmin, sync } = await call('getSettings');
  if (!canAdmin) { $('form').innerHTML = '<p>Only administrators of this Jira project can change the planner settings.</p>'; return; }
  const o = await call('jiraOptions'), c = s.calendar;
  const field = (label, html, hint = '') => '<div class="field"><label>' + label + '</label><div>' + html + '</div>' + (hint ? '<small>' + hint + '</small>' : '') + '</div>';
  // Folded sections: most projects only need the tab switch, the start date, working days and holidays.
  const more = (title, html) => '<details class="more"><summary>' + title + '</summary>' + html + '</details>';
  $('form').innerHTML =
    '<fieldset><legend>Project plan tab</legend>' +
    field('Show in this project', '<label><input type="checkbox" id="showPage"' + (s.showPage ? ' checked' : '') + '> Show the Project plan tab in this project</label>', 'Saved as soon as you tick it. Reload the project to see the tab.') +
    '</fieldset><fieldset><legend>Schedule</legend>' +
    field('Project start', '<input type="date" name="projectStart" value="' + esc(s.projectStart) + '" required>', 'Tasks without links start here.') +
    field('Working days (hours)', '<div class="week">' + DAYS.map((d, i) => '<label>' + d + '<input type="number" min="0" max="24" step="0.5" name="week' + i + '" value="' + hours(c.week[i]) + '"></label>').join('') + '</div>') +
    field('Holidays', '<textarea name="holidays" placeholder="2026-12-25">' + esc(c.holidays.join('\n')) + '</textarea>', 'One date per line (YYYY-MM-DD). No work is planned on these days. Importing an MS Project file can copy its calendar.') +
    more('More schedule options',
    field('Schedule from', '<select name="scheduleFrom">' + options([['start', 'Project start (as soon as possible)'], ['finish', 'Project finish (as late as possible)']], s.scheduleFrom) + '</select> <input type="date" name="projectFinish" value="' + esc(s.projectFinish ?? '') + '">', 'From a finish date, every automatic task is planned as late as that date allows.') +
    field('Working day starts', '<input type="time" name="dayStart" value="' + hhmm(c.dayStart) + '">') +
    field('Hours per day', '<input type="number" min="1" max="24" step="0.5" name="dayMinutes" value="' + hours(c.dayMinutes) + '">', 'What "1 day" of duration means.')) +
    '</fieldset>' +
    more('Governance and money',
    field('Background sync', '<label><input type="checkbox" name="autoSync"' + (s.autoSync ? ' checked' : '') + '> Republish the schedule to Jira when issues or links change (hourly, as the app)</label>',
      (sync ? 'Last run ' + esc(sync.at.slice(0, 16).replace('T', ' ')) + (sync.error ? ': ' + esc(sync.error) : ': ' + sync.updated + ' issues updated' + (sync.failed?.length ? ', ' + sync.failed.length + ' refused' : '')) + '. ' : '') +
      'New issues, new links and finished work move planned dates without anyone opening the planner. The planner owns Start and Due date of planned issues.') +
    field('Require approval', '<label><input type="checkbox" name="requireApproval"' + (s.requireApproval ? ' checked' : '') + '> Changes by people who are not project admins become change requests</label>') +
    field('Tell people about new dates', '<label><input type="checkbox" name="notifyDateChanges"' + (s.notifyDateChanges ? ' checked' : '') + '> After a save, comment on each issue whose planned dates moved, so Jira emails its watchers</label>') +
    field('Project priority', '<input type="number" min="0" max="1000" name="priority" value="' + (s.priority ?? 500) + '">', 'Used when leveling resources across projects (higher keeps its dates).') +
    field('Budget', '<input type="number" min="0" name="budget" value="' + (s.budget ?? '') + '">') +
    field('Cost code', '<input type="text" name="costCode" value="' + esc(s.costCode ?? '') + '">', 'Written on every row of the financial export (e.g. your ERP project or cost-centre code).') +
    field('Health rules', '<textarea name="healthRules" placeholder="spi < 0.95 amber Behind schedule">' + esc((s.healthRules ?? []).map(r => r.metric + ' ' + r.op + ' ' + r.value + ' ' + r.status + (r.label ? ' ' + r.label : '')).join('\n')) + '</textarea>',
      'One rule per line: metric, comparison, value, amber or red, label. Metrics: spi, cpi, overdueTasks, negativeSlackTasks, lateMilestones, highRisks, finishVarianceDays, percentComplete. Empty = default rules.')) +
    more('Jira mapping (scope, links, fields, issue types)',
    field('Scope (JQL)', '<input type="text" name="jql" value="' + esc(s.jql) + '" placeholder="issuetype != Bug" style="width:100%">', 'Added to "project = this project". Leave empty to plan every issue.') +
    field('Dependency link type', '<select name="linkType">' + options(o.linkTypes.map(t => [t.name, t.name + ' (' + t.outward + ')']), s.linkType) + '</select>', 'Predecessor "' + esc(o.linkTypes.find(t => t.name === s.linkType)?.outward ?? 'blocks') + '" successor.') +
    field('Start date field', '<select name="startField">' + options([['', 'None (write Due date only)'], ...o.dateFields.map(f => [f.id, f.name])], s.startField ?? '') + '</select>', 'Planned finish is written to Due date. Both fields must be on the issue edit screen.') +
    field('Team date field', '<select name="teamDateField" aria-label="Team date field">' + options([['auto', 'Detect Team date'], ['', 'Off'], ...o.dateFields.filter(f => /^customfield_\d+$/.test(f.id)).map(f => [f.id, f.name])], s.teamDateField ?? 'auto') + '</select>', 'Choose the same date field as Delivery Hub Teams if it uses a custom name.') +
    field('Issue type for new tasks', '<select name="taskType">' + options([['', 'Task (default)'], ...o.issueTypes.map(t => [t.id, t.name])], s.taskType ?? '') + '</select>') +
    field('Issue type for milestones', '<select name="milestoneType">' + options([['', 'Same as tasks'], ...o.issueTypes.map(t => [t.id, t.name])], s.milestoneType ?? '') + '</select>')) +
    '<div class="actions"><button class="primary">Save settings</button></div>';
  $('form').onsubmit = async e => {
    e.preventDefault();
    const f = new FormData($('form')), min = v => Math.round(Number(v) * 60), [h, m] = String(f.get('dayStart')).split(':').map(Number);
    const next = {
      projectStart: f.get('projectStart'), jql: f.get('jql'), linkType: f.get('linkType'), startField: f.get('startField') || null, teamDateField: f.get('teamDateField'),
      taskType: f.get('taskType') || null, milestoneType: f.get('milestoneType') || null,
      autoSync: f.get('autoSync') === 'on', scheduleFrom: f.get('scheduleFrom'), projectFinish: f.get('projectFinish') || null, requireApproval: f.get('requireApproval') === 'on', notifyDateChanges: f.get('notifyDateChanges') === 'on', priority: Number(f.get('priority')) || 0,
      budget: f.get('budget') === '' ? null : Number(f.get('budget')), costCode: f.get('costCode'),
      healthRules: String(f.get('healthRules')).trim() ? String(f.get('healthRules')).trim().split('\n').map(line => { const [metric, op, value, status, ...label] = line.trim().split(/\s+/); return { metric, op, value: Number(value), status, label: label.join(' ') || metric + ' ' + op + ' ' + value }; }) : null,
      calendar: { week: DAYS.map((_, i) => min(f.get('week' + i))), dayStart: h * 60 + (m || 0), dayMinutes: min(f.get('dayMinutes')), holidays: String(f.get('holidays')).split(/\s+/).filter(Boolean) }
    };
    try { await call('saveSettings', { settings: next }); toast('Settings saved. Reopen the planner to see the new schedule.'); } catch (err) { toast(err.message, 'error'); }
  };
  // The switch saves on its own: turning the tab on should not need the whole form.
  $('showPage').onchange = async e => {
    const on = e.target.checked;
    try { await call('saveSettings', { settings: { showPage: on } }); toast(on ? 'The Project plan tab is on. Reload the project to see it.' : 'The Project plan tab is hidden.'); }
    catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
  };
}

load().catch(e => { $('notice').hidden = false; $('notice').textContent = e.message; $('form').innerHTML = ''; });

// Delivery Hub Teams planner UI (ported from team-planner.html). The backend owns the plan; this page previews and sends changes.
import { createModel, leaveMode, absenceIssue, slotCounts, dateStatus, LEAVE_REASONS, SCENARIO_KINDS } from '../../src/shared/model.js';
import { estimate, toSlots } from '../../src/shared/estimate.js';
import { call, openIssue, openLink, isLocal, session } from '../common/backend.js';
import { $, esc, options, modal as showModal } from '../common/ui.js';
import { rulesHtml } from '../common/rules.js';
import { capacity, slotKinds, health } from '../../src/shared/capacity.js';
import { recommendWork, reviewWork } from '../../src/shared/recommend.js';

const colors = [['#248275', '#d8eee8', '#184e46'], ['#7460a8', '#e9e3f5', '#493c69'], ['#ad7331', '#f5e9d4', '#6e4d24'], ['#4676a4', '#dfeaf5', '#304e70'], ['#aa626b', '#f6e4e5', '#6b3c44'], ['#68813f', '#e8efd9', '#455827'],
  ['#a04f93', '#f3e1ef', '#662f5d'], ['#2f8fa3', '#d9eef2', '#1d5a67'], ['#b5553c', '#f7e2db', '#74331f'], ['#5560b8', '#e1e4f7', '#353d7a'], ['#4d9150', '#deefdd', '#2d5c30'], ['#9c8a1f', '#f3efcf', '#5f5410'],
  ['#6b7785', '#e6e9ed', '#3f4852'], ['#c25f8f', '#f8e2ec', '#7a3556'], ['#8a6248', '#efe4db', '#573c2a']];

// Workspace (set by useWorkspace)
let settings, today, me, M, people, projects, systems, types, state, plan, likely;
let teams = [], appAdmin = false, undo = null, scenario = null, sync = [], sourceFilter = 'all', releases = [], releaseFilter = 'all'; // scenario: unsaved what-if { list, summaries, next, slots }
try { session.team ??= sessionStorage.getItem('relay.team') ?? undefined; } catch {} // ??=: the other side of this page (planner or settings) may have picked a team already
let fmt, span, slotLabel, hrs, leaveText, daysLate, dueText, who, effectiveWork, duration, spent, statusOf, eligible, finish, off;
let spd, slotH, weekSlots, timeInJira = false, logsWarning = '', refreshFailed = null;
// View state
let role = 'member', pmProject = 0, member = 2;
try { const last = sessionStorage.getItem('relay.preview.role'); if (['member', 'team', 'pm'].includes(last)) role = last; const w = sessionStorage.getItem('relay.preview.member'); if (w !== null) member = Number(w); } catch {}
let horizon = 6, capMonth = 0, accuracyBy = 'type', period = null, pmCal = 'all', personFilter = 'all', tab = role === 'pm' ? 'outlook' : 'home', filter = 'all', showAll = false, draft = null, formValues = null, busy = false, booted = false;
let queueLayout = 'board';
let taskPanel = null;
const activeTaskPanel = () => $('modal').open ? taskPanel : null;

function showPanel(title, html) {
  $('dialogFooter').replaceChildren();
  showModal(title, html);
  $('body').scrollTop = 0;
}

function modal(title, html) {
  taskPanel = null;
  showPanel(title, html);
}

function taskAction(id, title, html, panel = activeTaskPanel()) {
  const task = id && state.tasks.find(t => t.id === id);
  if (!task || panel?.id !== id) return modal(title, (task ? '<p class="sub">' + esc(task.name) + '</p>' : '') + html);
  taskPanel = panel;
  panel.editing = true;
  draft = null;
  formValues = null;
  showPanel(task.name, '<div class="task-editor"><div class="task-editor-context">' + (panel.board ? '' : '<button type="button" class="link" data-back-task>← Back to task</button>') + '<span class="sub">' +
    esc(projects[task.p].name) + (task.key ? ' · ' + esc(task.key) : '') + '</span></div><h3 id="taskEditorTitle" tabindex="-1">' + esc(title) + '</h3>' +
    html + '<section id="taskImpact" aria-labelledby="taskImpactTitle" hidden></section></div>');
  // Keep the form's submit and validation behavior when its buttons move outside the scrollable body.
  const form = $('body').querySelector('.task-editor form');
  const actions = form.querySelector('.actions');
  actions.id = 'taskEditActions';
  for (const button of actions.querySelectorAll('button')) button.setAttribute('form', form.id);
  $('dialogFooter').append(actions);
  $('taskEditorTitle').focus();
}
const cancelTaskAction = id => id && activeTaskPanel()?.id === id ? 'data-back-task' : 'data-dismiss';
const submitButton = form => form && Array.from(form.elements).find(control => control.type === 'submit');

function finishAction(panel, message) {
  render();
  if (panel && activeTaskPanel() !== panel) return announce(message);
  if (panel && !panel.board && taskDetail(panel.id, message)) return;
  if ($('modal').open) $('modal').close();
  announce(message);
}
const viewKey = () => 'delivery-hub:teams:' + (session.team ?? 'default') + ':' + role;
function restoreView() {
  tab = role === 'pm' ? 'outlook' : 'home';
  queueLayout = 'board';
  try {
    const saved = JSON.parse(localStorage.getItem(viewKey()));
    if (saved?.tab) tab = saved.tab;
    if (saved?.queueLayout === 'list') queueLayout = 'list';
    if (me.pmProjects.includes(saved?.project)) pmProject = saved.project;
    if (saved?.person != null && people[saved.person] && !people[saved.person].archived) personFilter = saved.person;
  } catch { /* use defaults */ }
}

function useWorkspace(ws) {
  settings = ws.settings; today = ws.today; me = ws.me; state = ws.state;
  M = createModel(settings, today);
  if (ws.teams) { teams = ws.teams; session.team = ws.team; appAdmin = !!ws.admin; } // getWorkspace only
  undo = ws.undo ?? null; sync = ws.sync ?? []; releases = ws.releases ?? [];
  ({ people, projects, systems, types, fmt, span, slotLabel, hrs, leaveText, daysLate, dueText, who, effectiveWork, duration, spent, statusOf, eligible, finish, off, spd, slotH, weekSlots } = M);
  if (!me.demo) { role = me.access; member = me.person; }
  if (role === 'pm' && !me.pmProjects.includes(pmProject)) pmProject = me.pmProjects[0] ?? 0;
  if (!people[member]) member = 0;
  plan = M.schedule(state);
  likely = likelyOf(state, plan);
  if (scenario) scenario = replay(scenario.list);
  timeInJira = !!ws.timeInJira;
  logsWarning = ws.logsWarning ?? '';
  refreshFailed = ws.refreshFailed ?? null; // team manager only
  if (!booted) { booted = true; setPeriod('week', anchorDay()); restoreView(); }
}
const demoCtx = () => ({ role, member });
// ---- Period shown by every calendar, timesheet and report: a day, week, month or custom range (ISO dates) ----
const DAY = 86400000, MAX_DAYS = 62;
const isoAdd = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const weekday = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
const anchorDay = () => (today < settings.general.planStart ? settings.general.planStart : today);
function setPeriod(mode, anchor) {
  if (mode === 'day') { let d = anchor; while (weekday(d) % 6 === 0) d = isoAdd(d, 1); period = { mode, from: d, to: d }; }
  else if (mode === 'month') { const [y, m] = anchor.split('-').map(Number); period = { mode, from: new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10), to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) }; }
  else { const monday = isoAdd(anchor, -((weekday(anchor) + 6) % 7)); period = { mode: 'week', from: monday, to: isoAdd(monday, 6) }; }
}
function shiftPeriod(dir) {
  const { mode, from, to } = period;
  if (mode === 'day') { let d = isoAdd(from, dir); while (weekday(d) % 6 === 0) d = isoAdd(d, dir); setPeriod('day', d); }
  else if (mode === 'week') setPeriod('week', isoAdd(from, 7 * dir));
  else if (mode === 'month') { const [y, m] = from.split('-').map(Number); setPeriod('month', new Date(Date.UTC(y, m - 1 + dir, 1)).toISOString().slice(0, 10)); }
  else { const len = (Date.parse(to) - Date.parse(from)) / DAY + 1; period = { mode, from: isoAdd(from, len * dir), to: isoAdd(to, len * dir) }; }
}
const periodRange = () => (period ? { from: period.from, to: period.to } : undefined);
/** First and last workday index of the period (empty when last < first). */
const periodDays = () => [M.cal.dayIndex(period.from, true), M.cal.dayIndex(period.to)];
const inPeriod = iso => iso >= period.from && iso <= period.to;
function periodLabel() {
  const d = (iso, o) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
  if (period.mode === 'day') return d(period.from, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  if (period.mode === 'month') return d(period.from, { month: 'long', year: 'numeric' });
  // A week reads Monday–Friday like the calendar columns; weekend entries still count in its totals.
  return d(period.from, { day: 'numeric', month: 'short' }) + ' – ' + d(period.mode === 'week' ? isoAdd(period.from, 4) : period.to, { day: 'numeric', month: 'short' });
}
/** Day / week / month / custom switch with previous, next and today. */
function periodPicker() {
  return '<div class="period-bar"><select id="periodMode" aria-label="Period">' + options([['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['custom', 'Custom']], period.mode) + '</select>' +
    (period.mode === 'custom'
      ? '<input type="date" id="periodFrom" aria-label="From" value="' + period.from + '"><input type="date" id="periodTo" aria-label="To" value="' + period.to + '"><button id="periodApply">Show</button>'
      : '<div class="period"><button class="arrow" data-shift="-1" aria-label="Previous">‹</button><b>' + periodLabel() + '</b><button class="arrow" data-shift="1" aria-label="Next">›</button></div><button id="periodToday">Today</button>') + '</div>';
}
const startBlocker = t => M.startBlocker(state, plan, t);
/** Coloured status label; `kind` picks the colour and defaults to the text. */
const pill = (text, kind = text) => '<span class="td-status s-' + kind.toLowerCase().replace(/ /g, '-') + '">' + text + '</span>';
const outlookKind = (d, p, low = d) => (!Number.isFinite(d) ? 'waiting' : low > p.due ? 'late' : d > p.due ? 'at-risk' : 'on-track');
const outlookPill = (d, p, low = d) => pill(outlookText(d, p, low), outlookKind(d, p, low));
/** The plan of `st` with no buffer used; its own `slots` if that cannot be planned. */
const likelyOf = (st, slots) => { try { return M.likelySchedule(st); } catch { return slots; } };
/** [likely, latest] finish of project i: without buffers, and with every buffer used. */
const forecastIn = (st, slots, low, i) => { const high = finish(st, slots, i); return [Math.min(finish(st, low, i), high), high]; };
const forecast = i => forecastIn(state, plan, likely, i);
/** Milestones whose forecast differs between the current plan and `next` (planned as `slots`), as likely – latest ranges. */
function impact(next, slots) {
  const low = likelyOf(next, slots);
  const rows = projects.map((p, i) => ({ p, old: forecast(i), now: forecastIn(next, slots, low, i) })).filter(x => !x.p.archived && (x.old[0] !== x.now[0] || x.old[1] !== x.now[1]));
  return { count: rows.length, html: rows.map(x => '<div class="detail"><b>' + esc(x.p.name) + ' · ' + span(...x.old) + ' → ' + span(...x.now) + '</b><small>Requested by ' + dueText(x.p) + ' · ' + outlookText(x.now[1], x.p, x.now[0]) + '</small></div>').join('') || '<p>All project forecasts hold.</p>' };
}
const movedIn = slots => state.tasks.filter(t => { const a = plan.get(t.id), b = slots.get(t.id); return b && (a.start !== b.start || a.end !== b.end || a.who !== b.who); });
/** Recalculate the what-if scenario on the current plan; drop it when its changes no longer fit. */
function replay(list) {
  try {
    let next = state, slots = plan;
    const summaries = [];
    for (const v of list) { const d = M.makeDraft(next, slots, v); ({ next, slots } = d); summaries.push(d.summary); }
    return { list, summaries, next, slots };
  } catch (e) { announce('The what-if scenario was discarded: ' + e.message); return null; }
}
/** Workday index of today, or -1 on weekends and before the plan starts. */
const todayDay = () => (today >= settings.general.planStart && M.cal.isWeekday(today) ? M.cal.dayIndex(today) : -1);
const active = list => list.map((x, i) => [x, i]).filter(([x]) => !x.archived);

async function load(quiet = false) {
  try {
    const ws = await call('getWorkspace', { demo: demoCtx(), range: periodRange() });
    if (ws.notMember) return gate(ws.isAdmin);
    useWorkspace(ws);
    // The first request can't know the period yet (it comes from the calendar), so fetch that period's entries once more.
    if (ws.range && (ws.range.from !== period.from || ws.range.to !== period.to)) return load();
    render();
  } catch (e) { if (!quiet) fatal(e.message); }
}
// The backend refreshes from Jira every 5 minutes; pick that up without a manual reload, but never under an open dialog.
const inPlanner = () => location.hash !== '#settings' && location.hash !== '#sap';
setInterval(() => { if (booted && document.visibilityState === 'visible' && inPlanner() && !$('modal').open && !busy) load(true); }, 5 * 60 * 1000);
function gate(isAdmin) {
  document.querySelector('nav.tabs').hidden = document.querySelector('.hero').hidden = true;
  // The SAP person is often on no team; the export page itself checks access.
  $('view').innerHTML = '<div class="gate"><h1>You are not on a team yet</h1><p class="sub">' + (isAdmin ? 'Open Delivery Hub Teams settings to add yourself and your team.' : 'Ask a Jira administrator or app manager to add you in Delivery Hub Teams settings.') + '</p><p>' + (isAdmin ? '<button type="button" class="primary" id="gateSettings">Open settings</button> ' : '') + '<button type="button" id="gateSap">Open the SAP export</button></p></div>';
  $('gateSap').onclick = () => { location.hash = 'sap'; };
  if (isAdmin) $('gateSettings').onclick = () => { location.hash = 'settings'; };
}
function fatal(msg) { $('view').innerHTML = '<div class="error-panel"><b>The plan could not be loaded.</b><br>' + esc(msg) + '</div>'; }

/** Send a change to the backend; it validates, applies and returns the new workspace. */
async function send(op, message = 'Change applied. The schedule and milestone forecasts are updated.', { error, opId } = {}) {
  if (busy) return;
  const panel = activeTaskPanel();
  busy = true;
  try {
    const ws = await call('apply', { op, demo: demoCtx(), opId: opId ?? crypto.randomUUID(), range: periodRange() });
    useWorkspace(ws);
    finishAction(panel, message + (ws.warning ? ' ' + ws.warning : ''));
    return true;
  } catch (e) {
    if (e.code === 'stale') { await load(); }
    if (error?.isConnected) {
      error.textContent = e.message;
      if (e.code === 'stale' && error.id === 'taskImpactError') {
        const confirm = $('apply') ?? $('dialogFooter').querySelector('[data-confirm-start]');
        if (confirm) confirm.disabled = true;
        error.textContent += $('editTaskChange') ? ' Choose Edit change, then preview again.' : ' Close this preview and try the move again.';
      }
    } else if (panel && activeTaskPanel() === panel) taskDetail(panel.id, e.message, true);
    else modal('Change could not be applied', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>');
  } finally { busy = false; }
}

function color(i) { const [a, b, c] = colors[i % colors.length]; return '--accent:' + a + ';--tint:' + b + ';--fg:' + c; }
function endWeek() {
  const w = s => Math.floor(s / weekSlots);
  return Math.max(w(M.now) + 3, ...state.tasks.map(t => w(t.ready)), ...[...plan.values()].filter(x => Number.isFinite(x.end)).map(x => w(x.end - 1)),
    ...[...state.leave, ...state.privateTime, ...state.fixed.map(f => ({ start: f.start, len: 1 })), ...state.tasks.flatMap(t => (t.history || []).map(h => ({ start: h.start, len: h.end - h.start })))].map(x => w(x.start + x.len - 1)));
}
function projectLink(i) { return '<button class="project" data-project="' + i + '"><i class="dot" style="' + color(i) + '"></i>' + esc(projects[i].name) + '</button>'; }
/** `low` is the likely finish: late when even that misses the date, at risk when only the buffers push it past. */
function outlookText(d, p, low = d) { return !Number.isFinite(d) ? 'Waiting' : low > p.due ? (n => n + ' workday' + (n === 1 ? '' : 's') + ' late')(daysLate(low, p.due)) : d > p.due ? 'At risk' : 'On track'; }
const pageInfo = {
  home: ['Overview', ''], sheet: ['Timesheet', 'Hours you have recorded against project tasks and internal work.'],
  report: ['Report', ''],
  queue: ['Work queue', 'See what is underway, what can start next, and what needs a decision.'],
  schedule: ['Team calendar', 'Assignments, protected time, and buffers across the team.'],
  coverage: ['Project coverage', 'Primary contacts, backups, and the systems each person covers.'],
  capacity: ['Capacity', 'Who has room each month, who is overloaded, and what nobody covers.'],
  outlook: ['Project outlook', 'Milestone forecasts, agreed starts, and notes shared with the team.'],
  releases: ['Releases', 'What shipped and what is coming: the Jira releases of your projects.']
};

function render() {
  const pm = role === 'pm', personal = role === 'member';
  const pages = personal ? ['home', 'queue', 'schedule', 'sheet', 'report'] : pm ? ['outlook', 'schedule', 'report', 'releases'] : ['home', 'queue', 'schedule', 'coverage', 'capacity', 'report', 'releases'];
  if (!pages.includes(tab)) tab = pages[0];
  try { localStorage.setItem(viewKey(), JSON.stringify({ tab, project: pmProject, person: personFilter, queueLayout })); } catch { /* storage can be disabled */ }
  $('roleBox').hidden = !me.demo; $('role').value = role;
  $('teamPick').hidden = teams.length < 2; $('teamPick').innerHTML = options(teams.map(t => [t.id, t.name]), session.team);
  $('memberPreview').hidden = !me.demo || !personal;
  $('memberPreview').innerHTML = options(active(people).map(([p, i]) => [i, p.name]), member);
  $('identity').hidden = me.demo; $('identity').textContent = me.demo ? '' : me.name + ' · ' + { member: 'Team member', team: 'Team manager', pm: 'Project manager' }[role];
  $('refresh').hidden = me.demo || role !== 'team';
  $('settingsLink').hidden = !isLocal && !appAdmin && (me.demo || role !== 'team'); // Jira admins and app managers: every team, demo too
  $('sapLink').hidden = role === 'member'; // team and project managers (the demo too: the page says it needs a live team); the SAP person also opens it from the no-team page
  $('reset').hidden = !(me.demo && role === 'team');
  $('footnote').textContent = me.demo ? 'Demo portfolio · Fictional data · Switch to live mode in Delivery Hub Teams settings' : 'Live plan · ' + (state.refreshedAt ? 'Jira refreshed ' + new Date(state.refreshedAt).toLocaleString('en-GB') : 'Not refreshed from Jira yet') + (refreshFailed ? ' · Automatic refresh failed, tried again hourly: ' + refreshFailed : '') + (state.externalError ? ' · ' + state.externalError : '') + (state.unmapped.length && role === 'team' ? ' · ' + state.unmapped.length + ' Jira issues need mapping (see settings)' : '');
  $('simulate').hidden = !(role === 'team' && ['home', 'queue', 'schedule', 'coverage', 'capacity'].includes(tab) || personal && ['home', 'sheet', 'schedule'].includes(tab));
  $('simulate').textContent = personal ? (tab === 'schedule' ? 'Protect time' : '＋ Log time') : scenario && role === 'team' ? '＋ Add task to what-if' : '＋ Add task';
  $('whatIf').hidden = $('simulate').hidden || role !== 'team' || !!scenario;
  const ownLeave = personal && tab === 'schedule' && leaveMode(settings.general) !== 'off';
  $('otherChanges').hidden = $('simulate').hidden || (personal && !ownLeave);
  $('otherChanges').textContent = personal ? 'Time off' : scenario && role === 'team' ? 'Other changes to what-if' : 'Other changes';
  const title = tab === 'home' ? (personal ? 'My work' : 'Team overview') : tab === 'sheet' ? 'My timesheet' : tab === 'schedule' && personal ? 'My calendar' : tab === 'schedule' && pm ? 'Project calendar' : tab === 'report' ? (personal ? 'My report' : pm ? 'Project report' : 'Team report') : pageInfo[tab][0];
  $('title').textContent = title;
  const counts = active(people).length + ' people across ' + active(projects).length + ' projects';
  $('intro').textContent = tab === 'home' ? (personal ? who(member).name + ' · ' + (who(member).role || 'Team member') : counts + '. Review available capacity and work that needs a decision.') : tab === 'report' ? (pm ? 'Project hours and delivery outlook for the chosen period.' : personal ? 'Your recorded work for the chosen period.' : 'Hours by person and project for the chosen period.') : (pm && tab === 'schedule' ? 'Who works on your projects and when, and where they are free. Their other work shows as busy time.' : personal && tab === 'schedule' ? 'Your assignments, protected time, and troubleshooting reserves.' : pageInfo[tab][1]);
  for (const k of Object.keys(pageInfo)) {
    const btn = $(k + 'Tab'); btn.hidden = !pages.includes(k);
    if (k === 'home') btn.textContent = personal ? 'My work' : 'Overview';
    btn.classList.toggle('active', k === tab); btn.setAttribute('aria-current', k === tab ? 'page' : 'false');
  }
  const views = { home: personal ? memberHome : managerHome, queue: queueView, schedule: () => (role === 'pm' ? pmCalendarHeader() : board()), coverage, capacity: capacityView, outlook: pmView, sheet: timesheetView, report: reportView, releases: releasesView };
  $('view').innerHTML = (scenario && role === 'team' ? scenarioPanel() : '') + views[tab]();
  // Phones show table rows as labelled blocks (CSS .stack); labels come from the header cells.
  for (const table of $('view').querySelectorAll('table.data:not(.load-table)')) {
    const heads = [...table.querySelectorAll('th')].map(th => th.textContent);
    table.classList.add('stack');
    for (const row of table.tBodies[0]?.rows ?? []) [...row.cells].forEach((td, i) => { td.dataset.label = heads[i] ?? ''; });
  }
}

function board() {
  // A project manager sees the people on their project; work on other projects only as busy time.
  const canLeave = role === 'team' || (role === 'member' && leaveMode(settings.general) !== 'off');
  const pmMode = role === 'pm', mine = pmMode ? (pmCal === 'all' ? me.pmProjects : [Number(pmCal)]) : [];
  const onProject = w => mine.some(i => projects[i] && (w === projects[i].lead || w === projects[i].back)) || state.tasks.some(t => mine.includes(t.p) && plan.get(t.id)?.who === w);
  const busy = '<div class="block other" style="STYLE" title="Busy with other work"><b>Other work</b><small>Busy</small></div>';
  const [d0, d1] = periodDays(), days = Math.max(0, d1 - d0 + 1), start = d0 * spd, cols = days * spd, dense = days > 10;
  /** A block that is not a task: its two lines double as the hover text, since narrow blocks cut them off. */
  const plain = (css, title, sub, attrs = '') => '<' + (attrs ? 'button' : 'div') + ' class="block ' + css + '" ' + attrs + ' style="STYLE" title="' + esc(title + ' · ' + sub) + '"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></' + (attrs ? 'button' : 'div') + '>';
  const reserveRows = state.reserve ?? M.reserve(state); // PMs and members get the hours from the server; the team manager works them out
  const partsText = p => [['Overhead', p.overhead], ['Other Jira work', p.other], ['Support', p.support]].filter(([, x]) => x >= 0.05).map(([l, x]) => l + ' ' + Math.round(x * 10) / 10 + 'h').join(' · ');
  const t0 = (todayDay() - d0) * spd, todayCol = t0 >= 0 && t0 < cols ? '<i class="today-col" style="grid-row:1;grid-column:' + (t0 + 1) + '/span ' + spd + '"></i>' : '';
  const rows = people.map((p, w) => {
    if (p.archived || (role === 'member' && w !== member) || (role === 'pm' && !onProject(w))) return '';
    const blocks = [];
    function add(a, b, html) {
      if (b <= start || a >= start + cols) return;
      const col = Math.max(a, start) - start + 1, len = Math.min(b, start + cols) - Math.max(a, start);
      blocks.push(html.replace('STYLE', 'grid-row:1;grid-column:' + col + '/span ' + len + ';'));
    }
    /** Add a block over each run of consecutive slots in `list` (ascending). */
    function addRuns(list, html) { for (let i = 0; i < list.length; i++) { let j = i; while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++; add(list[i], list[j] + 1, html); i = j; } }
    for (const t of state.tasks) {
      if (pmMode && !mine.includes(t.p)) {
        for (const h of t.history || []) if (h.who === w) add(h.start, h.end, busy);
        const x = plan.get(t.id);
        if (x.who === w && x.at) addRuns(x.at, busy);
        continue;
      }
      for (const h of t.history || []) if (h.who === w) add(h.start, h.end, '<button class="block done" data-task="' + t.id + '" style="STYLE' + color(t.p) + '" title="' + esc(projects[t.p].name + ' · Worked · ' + t.name) + '"><b>' + esc(projects[t.p].name) + '</b><small>Worked · ' + esc(t.name) + '</small></button>');
      const x = plan.get(t.id);
      if (!Number.isFinite(x.start)) {
        const fixed = state.fixed.find(f => f.taskId === t.id);
        if (fixed && t.firstStart == null && x.who === w) add(fixed.start, fixed.start + duration(t), '<button class="block meeting fixed" data-task="' + t.id + '" style="STYLE' + color(t.p) + '" title="' + esc(projects[t.p].name + ' · ' + t.name + ' · Fixed start · At risk') + '"><b>' + esc(projects[t.p].name) + '</b><small>Fixed start · At risk</small></button>');
        continue;
      }
      if (x.who !== w) continue;
      const fixed = state.fixed.some(f => f.taskId === t.id), n = Math.max(1, effectiveWork(t) - spent(t)), at = x.at ?? [];
      const label = t.actual != null ? 'Done · ' : t.started ? 'In progress · ' : fixed ? 'Fixed start · ' + (x.late ? 'At risk · ' : '') : '';
      const card = (css, title, subtitle) => '<button class="block ' + css + '" data-task="' + t.id + '" style="STYLE' + color(t.p) + '" title="' + esc(projects[t.p].name + ' · ' + t.name + ' · ' + subtitle) + '"><b>' + esc(title) + '</b><small>' + esc(subtitle) + '</small></button>';
      // The team manager drags a task that has not started to another day or person; that sets a fixed start there.
      const drag = role === 'team' && !t.started && !t.wait && t.actual == null && t.firstStart == null ? '" draggable="true" data-drag="' + t.id : '';
      addRuns(at.slice(0, n), card((fixed ? 'meeting fixed ' : '') + (t.actual != null ? 'done' : '') + drag, projects[t.p].name, label + t.name));
      if (at.length > n) addRuns(at.slice(n), card('buffer', 'Buffer', projects[t.p].name + ' · ' + t.name));
    }
    for (const block of state.privateTime.filter(x => x.who === w)) add(block.start, block.start + block.len, pmMode ? plain('private', 'Unavailable', 'Private time') : plain('private', dense ? 'Private' : 'Private time', block.name, 'data-private="' + block.id + '"'));
    // Reserved time (overhead, other Jira work, support): nobody plans inside it; the PM sees only that it is busy.
    const parts = new Map(reserveRows.filter(r => r.who === w && r.parts).map(r => [r.week, r.parts]));
    const reserved = [...(plan.reserved?.[w] ?? [])].sort((a, b) => a - b), week = s => Math.floor(s / weekSlots);
    for (let i = 0; i < reserved.length; i++) {
      let j = i; while (j + 1 < reserved.length && reserved[j + 1] === reserved[j] + 1 && week(reserved[j + 1]) === week(reserved[i])) j++; // one block per run within a week, as the parts are per week
      const p = parts.get(week(reserved[i]));
      add(reserved[i], reserved[j] + 1, plain('reserved', 'Reserved', pmMode || !p ? 'Busy' : partsText(p) + ' this week'));
      i = j;
    }
    // One block per time-off entry, so it can be opened to reschedule or remove it.
    for (const l of state.leave.filter(l => l.who === w)) add(l.start, l.start + l.len, plain('away', 'Time off', l.reason || 'Unavailable', canLeave ? 'data-leave-who="' + w + '" data-leave-start="' + l.start + '"' : ''));
    for (let d = start; d < start + cols; d++) { if (!off(w, d)) continue; let e = d + 1; while (e < start + cols && off(w, e)) e++; add(d, e, M.isHoliday(d) ? plain('away', 'Holiday', 'Public holiday') : plain('away', dense ? 'Off' : 'Not working', 'Outside working hours')); d = e - 1; }
    // Free time from now on, so managers can see where a task fits; clicking it starts "Add a task" there.
    const load = role === 'member' ? [] : loadSlots(start, cols, w).map((k, i) => (k === 'free' && start + i < M.now ? 'past' : k));
    for (let d = 0; d < load.length; d++) { if (load[d] !== 'free') continue; let e = d + 1; while (e < load.length && load[e] === 'free') e++; add(start + d, start + e, '<button class="block free" data-free-who="' + w + '" data-free-start="' + (start + d) + '" data-free-hours="' + (e - d) * slotH + '" style="STYLE" title="Free · ' + (e - d) * slotH + 'h · Add a task here"><b>Free · ' + (e - d) * slotH + 'h</b><small>Add a task</small></button>'); d = e - 1; }
    const freeHours = load.filter(k => k === 'free').length * slotH;
    return '<div class="person grid"><div class="who"><span class="avatar">' + esc(p.initials) + '</span><div><b>' + esc(p.name) + '</b><small>' + (role === 'member' ? esc(p.role || '') : '<span class="free-h">' + freeHours + 'h free</span>') + '</small></div></div><div class="lane" data-who="' + w + '" data-start="' + start + '" data-cols="' + cols + '" style="grid-template-columns:repeat(' + cols + ',minmax(0,1fr))">' + todayCol + blocks.join('') + '</div></div>';
  }).join('');
  const key = (css, text) => '<span><i class="block ' + css + '"></i>' + text + '</span>';
  const legend = '<div class="legend" style="' + color(0) + '">' + key('', 'Planned work') + key('buffer', 'Buffer for troubleshooting') + key('private', 'Private time') + key('reserved', 'Reserved') + key('away', 'Away or not working') + (pmMode ? key('other', 'Other work') : '') + (role === 'member' ? '' : key('free', 'Free')) + '<span>' + slotH + 'h slots</span></div>';
  const head = '<div class="section-head">' + periodPicker() + (role === 'team' ? '<span class="sub">Drag a task to move it</span>' : '') + '</div>' + myRequests();
  if (!days) return '<section class="panel">' + head + '<p class="empty">No workdays in this period.</p></section>';
  return '<section class="panel">' + head + '<div class="scroll"><div class="board" style="--days:' + days + ';min-width:' + Math.max(750, 175 + days * (dense ? 100 : 110)) + 'px"><div class="grid days"><div>Team member</div>' + Array.from({ length: days }, (_, i) => '<div' + (d0 + i === todayDay() ? ' class="today"' : '') + '>' + fmt(start + i * spd, { weekday: 'short', day: 'numeric' }) + (d0 + i === todayDay() ? ' · Today' : '') + (M.isHoliday(start + i * spd) ? ' · Holiday' : '') + '</div>').join('') + '</div>' + rows + '</div></div><div class="foot">' + legend + '</div></section>';
}

function milestones() {
  const indices = active(projects).map(([, i]) => i).filter(i => filter === 'all' || String(i) === filter), list = showAll ? indices : indices.slice(0, 5);
  // One scale for every row: from now to the last forecast or requested date shown.
  const t0 = M.now, t1 = Math.max(t0 + 1, ...list.flatMap(i => [forecast(i)[1], projects[i].due]).filter(Number.isFinite)), at = s => (100 * Math.min(1, Math.max(0, (s - t0) / (t1 - t0)))).toFixed(1) + '%';
  const line = (low, d, p) => '<div class="mile s-' + outlookKind(d, p, low) + '" role="img" aria-label="Forecast ' + span(low, d) + ', requested by ' + dueText(p) + '" title="Forecast ' + span(low, d) + ' · requested by ' + dueText(p) + '" style="--a:' + at(low) + ';--b:' + at(d) + ';--due:' + at(p.due) + '">' + (Number.isFinite(d) ? '<i></i>' : '') + (Number.isFinite(p.due) ? '<u></u>' : '') + '</div>';
  return '<section class="panel" id="milestones"><div class="section-head"><div><h2>Project milestones</h2><p>Likely finish of each project’s planned work, and the latest if every buffer is used. On the timeline the bar is that range and the line is the requested date.</p></div><select id="filter" aria-label="Filter milestones by project"><option value="all">All projects</option>' + active(projects).map(([p, i]) => '<option value="' + i + '" ' + (filter === String(i) ? 'selected' : '') + '>' + esc(p.name) + '</option>').join('') + '</select></div><div class="scroll"><table class="data"><thead><tr><th>Project</th><th>Primary</th><th>Requested by</th><th>Forecast</th><th style="width:32%">Today to ' + fmt(t1) + '</th><th>Outlook</th></tr></thead><tbody>' + list.map(i => { const [low, d] = forecast(i), p = projects[i]; return '<tr><td>' + projectLink(i) + '</td><td>' + esc(who(p.lead).short) + '</td><td>' + dueText(p) + '</td><td>' + span(low, d) + '</td><td>' + line(low, d, p) + '</td><td>' + outlookPill(d, p, low) + '</td></tr>'; }).join('') + '</tbody></table></div>' + (indices.length > 5 ? '<div class="foot"><span>' + list.length + ' of ' + indices.length + ' projects</span><button class="link" id="more">' + (showAll ? 'Show fewer' : 'Show all projects') + '</button></div>' : '') + '</section>';
}
function coverage() {
  const works = p => ((p.days ?? [0, 1, 2, 3, 4]).length === 5 ? 'Mon–Fri' : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].filter((_, k) => p.days.includes(k)).join(', ')) + ' · ' + (p.hoursPerDay ?? settings.general.workdayHours) + 'h a day';
  const skills = p => p.skills.map(k => esc(systems[k])).join(', ') || '—';
  return tableBox('Team and skills', ['Name', 'Job title', 'Works', 'Skills'], active(people).map(([p]) => [esc(p.name), esc(p.role || '—'), works(p), skills(p)]), 'No team members yet.') + '<section class="panel"><div class="section-head"><div><h2>Project contacts</h2><p>Select a project for system-level coverage and scheduled tasks.</p></div></div><div class="scroll"><table class="data"><thead><tr><th>Project</th><th>Primary</th><th>Backup</th><th>Systems</th></tr></thead><tbody>' + active(projects).map(([p, i]) => '<tr><td>' + projectLink(i) + '</td><td>' + esc(who(p.lead).name) + '</td><td>' + (p.back === null ? 'No backup' : esc(who(p.back).name)) + '</td><td>' + p.systems.length + '</td></tr>').join('') + '</tbody></table></div></section>';
}

const ownTask = t => role === 'member' && t.actual == null && plan.get(t.id)?.who === member;
const canMove = t => t.actual == null && (role === 'team' || ownTask(t));
const laneOf = t => M.queueLane(state, plan, t);
const canRank = t => role === 'team' && !t.started && t.actual == null;
const queueLabels = { upcoming: 'Upcoming', ready: 'Ready to start', running: 'In progress', waiting: 'Waiting', done: 'Done' };
function queueView() {
  const personal = role === 'member', forWhom = personal ? String(member) : personFilter;
  const items = state.tasks.filter(t => (forWhom === 'all' || String(plan.get(t.id).who) === forWhom) && (sourceFilter === 'all' || (t.src ?? '') === sourceFilter)).sort((a, b) => a.rank - b.rank);
  const lanes = { upcoming: [], ready: [], running: [], waiting: [], done: [] };
  for (const t of items) lanes[laneOf(t)].push(t);
  lanes.ready.sort((a, b) => plan.get(a.id).start - plan.get(b.id).start || a.rank - b.rank);
  lanes.done.sort((a, b) => (Number.isFinite(plan.get(b.id).end) ? plan.get(b.id).end : 0) - (Number.isFinite(plan.get(a.id).end) ? plan.get(a.id).end : 0));
  const keyTag = t => (t.key ? ' · ' + esc(t.key) : '') + srcTag(t);
  function tile(t, lane) {
    const x = plan.get(t.id), p = who(x.who);
    const movable = canMove(t), id = esc(t.id);
    const name = esc(projects[t.p].name + ' / ' + t.name);
    const drag = movable ? ' draggable="true" data-drag="' + id + '" data-row="' + id + '"' : '';
    const reason = lane === 'upcoming' ? '<span class="tile-detail tile-blocker">' + esc(startBlocker(t)) + '</span>' : '';
    const detail = lane === 'done' ? hrs(t.actual) + ' recorded' : t.wait ? esc(t.wait.reason) : span(x.start, x.end - 1);
    const move = '<button class="queue-move" type="button" data-move-task="' + id + '" aria-label="Move ' + name + '">Move…</button>';
    const finish = '<button class="primary queue-finish" type="button" data-move-task="' + id + '" data-move-destination="done" aria-label="Finish ' + name + '">Finish</button>';
    return '<div class="queue-card"' + drag + '><button class="task-tile" data-task="' + id + '"><span class="tile-project"><i class="dot" style="' + color(t.p) + '"></i>' + esc(projects[t.p].name) + ' / ' + esc(systems[t.s]) + keyTag(t) + '</span><strong>' + esc(t.name) + '</strong>' + reason + '<span class="tile-detail">' + detail + '</span><span class="tile-owner"><i>' + esc(p.initials) + '</i>' + esc(p.name) + '</span>' + (assigneeNote(t, x) ? '<span class="tile-warn">⚠ ' + esc(assigneeNote(t, x)) + '</span>' : '') + '</button>' +
      (movable ? '<div class="queue-card-actions">' + move + (lane === 'running' ? finish : '') + '</div>' : '') + '</div>';
  }
  function lane(label, cls, empty) {
    const list = lanes[cls], more = list.length - 3;
    return '<section class="lane-panel ' + cls + '" data-lane="' + cls + '"><h2' + (cls === 'done' ? ' id="queueDone" tabindex="-1"' : '') + '><i aria-hidden="true"></i>' + label + ' <span>' + list.length + '</span></h2>' +
      list.slice(0, 3).map(t => tile(t, cls)).join('') +
      (more > 0 ? '<details><summary class="more-summary">Show ' + more + ' more</summary>' + list.slice(3).map(t => tile(t, cls)).join('') : '') +
      (list.length ? '' : '<p class="lane-empty">' + empty + '</p>') + '</section>';
  }
  function row(t) {
    const x = plan.get(t.id), drag = canRank(t) ? ' draggable="true" data-drag="' + esc(t.id) + '" title="Drag to change its priority (or Alt+↑/↓)"' : '';
    const stage = laneOf(t);
    return '<tr data-row="' + esc(t.id) + '"' + drag + '><td><button class="link" data-task="' + esc(t.id) + '">' + esc(t.name) + '</button><small class="meta-line">' + esc(projects[t.p].name) + ' / ' + esc(systems[t.s]) + keyTag(t) + '</small></td><td>' + esc(who(x.who).name) + (assigneeNote(t, x) ? '<small class="meta-line">⚠ ' + esc(assigneeNote(t, x)) + '</small>' : '') + '</td><td>' + span(x.start, x.end - 1) + '</td><td>' +
      (stage === 'upcoming' ? pill('Upcoming', 'queued') + '<small class="meta-line">' + esc(startBlocker(t)) + '</small>' : stage === 'ready' ? pill('Ready to start', 'queued') : pill(statusOf(t))) + '</td></tr>';
  }
  const table = group => '<div class="scroll"><table class="data"><thead><tr><th>Task and system</th><th>Owner</th><th>Work window</th><th>State</th></tr></thead><tbody>' + group.map(row).join('') + '</tbody></table></div>';
  const toggle = '<div class="queue-layout" role="group" aria-label="Work queue view">' +
    [['board', 'Board'], ['list', 'Priority list']].map(([id, label]) => '<button type="button" data-queue-layout="' + id + '" aria-pressed="' + (queueLayout === id) + '">' + label + '</button>').join('') + '</div>';
  const tools = '<div class="queue-tools"><div class="row">' + (personal ? '' : '<label>Team member <select id="personFilter">' + options([['all', 'Everyone'], ...active(people).map(([p, i]) => [i, p.name])], personFilter) + '</select></label>') +
    ((settings.sources ?? []).length ? '<label>From <select id="sourceFilter">' + options([['all', 'Everywhere'], ['', 'Created in Jira'], ...settings.sources.map(x => [x.name, x.name])], sourceFilter) + '</select></label>' : '') + '</div>' + toggle + '</div>';
  if (queueLayout === 'list') {
    const hint = personal ? 'Your assignments in priority order. The team manager can change the order.' : 'Assignments in priority order. Drag an unstarted task onto another row to preview a change.';
    return tools + '<section class="panel"><div class="section-head"><div><h2>Priority list</h2><p>' + hint + '</p></div></div>' +
      (items.length ? table(items) : '<p class="empty">No tasks match the current filters.</p>') + '</section>';
  }
  return tools + '<div class="queue-guide"><p class="sub queue-hint">Drag a card or choose <b>Move…</b> to review a change. Tasks in <b>Ready to start</b> can be worked on in parallel.</p>' +
    '<button class="link queue-done-link" data-jump="queueDone">View Done (' + lanes.done.length + ')</button></div><div class="swimlanes">' +
    lane(queueLabels.upcoming, 'upcoming', 'No tasks waiting on a prerequisite or a start date.') +
    lane(queueLabels.ready, 'ready', lanes.upcoming.length ? 'Upcoming cards show what needs to happen first.' : 'No tasks ready to start.') +
    lane(queueLabels.running, 'running', 'No tasks in progress.') + lane(queueLabels.waiting, 'waiting', 'No tasks waiting on a blocker.') +
    lane(queueLabels.done, 'done', 'Finished tasks appear here.') + '</div>';
}

function taskDetail(id, message = '', error = false) {
  const t = state.tasks.find(t => t.id === id), x = plan.get(id);
  if (!t || !x || (role === 'pm' && !me.pmProjects.includes(t.p)) || (role === 'member' && x.who !== member)) return false;
  const blocker = laneOf(t) === 'upcoming' ? startBlocker(t) : '';
  let actions = '';
  if (t.actual == null && !t.started && !t.wait) actions = (role === 'team' ? '<button ' + (t.firstStart != null ? 'disabled' : '') + ' data-timing="' + id + '">' + (state.fixed.some(f => f.taskId === id) ? 'Edit fixed start' : 'Set a fixed start') + '</button>' : '') + '<button data-estimate="' + id + '">Edit estimate and buffer</button><button class="primary" data-start="' + id + '" ' + (blocker ? 'disabled>Start when ready' : '>Start task') + '</button>';
  if (t.wait) actions = '<button data-pause="' + id + '">Edit blocker</button><button class="primary" data-resume="' + id + '">Resolve blocker</button>';
  if (t.started && t.actual == null) actions = '<button data-pause="' + id + '">Mark waiting</button><button data-revise="' + id + '">Update expected duration</button><button class="primary" data-finish="' + id + '">Record finish</button>';
  if (role === 'member' && (!timeInJira || t.key)) actions += '<button data-log-task="' + id + '">Log time</button>';
  if (role === 'team' && !me.demo && t.key && Number.isFinite(x.end)) actions += '<button data-push="assignee" data-push-task="' + id + '">Set Jira assignee to ' + esc(who(x.who).short) + '</button>';
  // The person doing the work, or the team manager, answers the date the project manager asked for.
  if (t.actual == null && (role === 'team' || (role === 'member' && x.who === member)) && (me.demo || (t.key && settings.general.teamDateField))) {
    const atRisk = t.asked && x.end > (M.cal.dayIndex(t.asked) + 1) * spd;
    const confirm = t.asked && dateStatus(t) !== 'final' ? '<button ' + (atRisk ? '' : 'class="primary" ') + 'data-confirm-date="' + id + '">Confirm ' + M.fmtIso(t.asked) + '</button>' : '';
    const propose = '<button ' + (atRisk ? 'class="primary" ' : '') + 'data-propose-date="' + id + '">' + (dateStatus(t) === 'final' ? 'Change the agreed date' : 'Propose a date') + '</button>';
    actions += atRisk ? propose + confirm : confirm + propose;
  }
  if (role === 'pm') actions = ''; // read-only for project managers
  if (t.key) actions = '<button data-issue="' + esc(t.key) + '">Open ' + esc(t.key) + ' in Jira</button>' + actions;
  const returning = activeTaskPanel()?.id === id;
  if (!returning) taskPanel = { id, editing: false, opener: document.activeElement };
  taskPanel.editing = false;
  draft = null;
  formValues = null;
  const feedback = message ? '<p class="task-feedback' + (error ? ' late' : '') + '" role="' + (error ? 'alert' : 'status') + '">' + esc(message) + '</p>' : '';
  showPanel(t.name, feedback + taskCard(t, x, actions, blocker));
  if (returning) $('dialogTitle').focus();
  return true;
}
/** Releases: the Jira versions of the connected projects. Coming up first, then what shipped, newest first and grouped by month. */
const relWhen = r => (!r.date ? 'No date yet' : (d => (d === 0 ? 'today' : d > 0 ? 'in ' + d + ' day' + (d === 1 ? '' : 's') : -d + ' day' + (d === -1 ? '' : 's') + ' ago'))(Math.round((Date.parse(r.date) - Date.parse(today)) / 86400000)));
const relLinks = r => (r.url ? '<button data-open-link="' + esc(r.url) + '">' + (/jfrog/i.test(r.url) ? 'JFrog' : 'Link') + ' ↗</button>' : '') + (r.key !== 'DEMO' ? '<button data-open-link="' + esc('/projects/' + r.key + '/versions/' + r.id) + '">Jira ↗</button>' : '');
/** Project outlook: the project's latest release and the next one, in one line. */
function releaseStrip(i) {
  const p = projects[i], mine = releases.filter(r => r.p === i || (p.jiraKey && r.key === p.jiraKey));
  const last = mine.filter(r => r.released).sort((a, b) => b.date.localeCompare(a.date))[0], next = mine.filter(r => !r.released && r.date).sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!last && !next) return '';
  const part = (label, r) => '<span class="rs-part"><small>' + label + '</small><b>' + esc(r.name) + '</b><span class="sub">' + M.fmtIso(r.date) + ' · ' + relWhen(r) + '</span></span>';
  return '<div class="release-strip" style="' + color(i) + '"><span class="rs-icon" aria-hidden="true">📦</span>' + (last ? part('Latest release', last) + '<span class="rel-links">' + relLinks(last) + '</span>' : '<span class="rs-part"><small>Latest release</small><span class="sub">None yet</span></span>') + (next ? '<span class="rs-sep" aria-hidden="true"></span>' + part(next.date < today ? 'Next release · date passed' : 'Next release', next) : '') + '<button class="link rs-all" data-page="releases">All releases →</button></div>';
}
function releasesView() {
  const name = r => (projects[r.p] && r.p >= 0 ? projects[r.p].name : r.key);
  const mine = releases.filter(r => releaseFilter === 'all' || name(r) === releaseFilter);
  const when = relWhen, links = relLinks;
  const late = r => !r.released && r.date && r.date < today;
  const item = r => '<div class="rel-item' + (late(r) ? ' late' : r.released ? '' : ' next') + '" style="' + (r.p >= 0 ? color(r.p) : '') + '"><i class="rel-dot" aria-hidden="true"></i><div class="rel-body"><b>' + esc(r.name) + '</b><small><i class="dot"></i>' + esc(name(r)) + ' · ' + (r.date ? M.fmtIso(r.date) + ' · ' : '') + when(r) + (late(r) ? ' · <span class="late">date passed, not released</span>' : '') + '</small></div><div class="rel-links">' + links(r) + '</div></div>';
  const upcoming = mine.filter(r => !r.released).sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));
  const shipped = mine.filter(r => r.released).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
  const month = iso => (iso ? new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'No date');
  const byMonth = shipped.reduce((acc, r) => { const m = month(r.date); (acc[m] ??= []).push(r); return acc; }, {});
  const names = [...new Set(releases.map(name))];
  // Where the releases come from, and whether that sync is running (shown to whoever gets the sync status).
  const jf = sync.find(x => /jfrog/i.test(x.name)), jfLate = jf && (jf.problem || jf.errors || (jf.at && Date.now() - Date.parse(jf.at) > 2 * jf.every * 60000));
  const from = jf ? '<p class="sub rel-from">From JFrog through the sync · ' + (jf.at ? 'last run ' + ago(jf.at) + (jfLate ? ' · <b class="late">late</b>, new releases may be missing' : '') : esc(jf.problem)) + '</p>' : '';
  if (!releases.length) return '<section class="panel"><p class="empty">No releases yet. Releases are the Jira versions of your connected projects' + (me.demo ? '' : '; the sync script creates them from JFrog (docs/SYNC.md)') + '.</p></section>';
  return (names.length > 1 || from ? '<div class="queue-tools">' + (names.length > 1 ? '<label>Product <select id="releaseFilter">' + options([['all', 'All products'], ...names.map(n => [n, n])], releaseFilter) + '</select></label>' : '') + from + '</div>' : '') +
    '<section class="panel"><div class="section-head"><div><h2>Coming up</h2><p>Planned releases that are not out yet.</p></div><span class="sub">' + upcoming.length + '</span></div>' + '<div class="rel-wrap">' + (upcoming.length ? '<div class="rel-next">' + upcoming.map(item).join('') + '</div>' : '<p class="empty">Nothing planned.</p>') + '</div></section>' +
    '<section class="panel"><div class="section-head"><div><h2>Released</h2><p>Newest first.</p></div><span class="sub">' + shipped.length + '</span></div>' + '<div class="rel-wrap">' + (shipped.length ? Object.entries(byMonth).map(([m, list]) => '<h3 class="rel-month">' + m + '</h3><div class="rel-line">' + list.map(item).join('') + '</div>').join('') : '<p class="empty">Nothing released yet.</p>') + '</div></section>';
}
/** A small badge for tasks a script copied from another tool. */
const srcTag = t => (t.src ? ' <span class="src-tag">' + esc(t.src) + '</span>' : '');
/** '6 min ago', '3 h ago', '2 days ago'. */
const ago = at => { const m = Math.round((Date.now() - Date.parse(at)) / 60000); return m < 1 ? 'just now' : m < 120 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'; };
/** A sync script is late when it has not run for twice its interval; its last run can also report errors or conflicts. */
function syncBox() {
  if (role !== 'team' || !sync.length) return '';
  const rows = sync.map(x => {
    const late = x.at && Date.now() - Date.parse(x.at) > 2 * x.every * 60000, bad = x.problem || late || x.errors;
    const result = x.problem ? esc(x.problem) : x.created + ' new · ' + x.updated + ' updated · ' + x.closed + ' closed' + (x.conflicts ? ' · <b>' + x.conflicts + (x.conflicts === 1 ? ' needs' : ' need') + ' a look</b>' : '') + (x.errors ? ' · <b class="late">' + x.errors + ' error' + (x.errors === 1 ? '' : 's') + '</b>' : '') + (x.note ? '<small class="meta-line">' + esc(x.note) + '</small>' : '');
    return ['<b class="' + (bad ? 'late' : 'ok-text') + '">' + (bad ? '✗' : '✓') + '</b> ' + esc(x.name), x.at ? ago(x.at) + (late ? ' · <b class="late">late</b> (runs every ' + x.every + ' min)' : '') : '—', result, '<button class="link" data-issue="' + esc(x.issue) + '">' + esc(x.issue) + '</button>'];
  });
  return tableBox('Sync from other tools', ['Tool', 'Last run', 'Result', 'Sync issue'], rows, '');
}
/** A task's likely finish slot (exclusive). The no-buffer plan is its own run and can now and then place a task later, so never past the plan's. */
const likelyEnd = id => Math.min(likely.get(id)?.end ?? Infinity, plan.get(id).end);
/** Where the agreed date stands (Jira due date = asked, Team date = answered), with the forecast range to compare. */
function dateBlock(t, x, label) {
  const ds = dateStatus(t);
  if (!ds && !t.key && !me.demo) return '';
  const what = { final: '✓ Final: ' + M.fmtIso(t.asked ?? ''), asked: 'Asked for ' + M.fmtIso(t.asked ?? '') + ' · waiting for the team', open: (t.asked ? 'Asked for ' + M.fmtIso(t.asked) : 'No date asked') + ' · team says ' + M.fmtIso(t.promised ?? '') + ' · not agreed yet' }[ds] ?? 'No date asked';
  const range = Number.isFinite(x.end) ? 'Forecast finish: likely ' + fmt(likelyEnd(t.id) - 1) + ', latest ' + fmt(x.end - 1) : 'No forecast yet';
  return label('Agreed date') + '<p class="date-line date-' + (ds ?? 'none') + '">' + what + '</p><p class="sub">' + range + (M.missesFinal(t, x) ? ' · <b class="late">misses the final date</b>' : '') + '</p>';
}
/** Open tasks whose date needs the team: asked and not answered, not agreed, or final but planned to finish later. */
const datesToAgree = list => list.filter(t => t.actual == null && (['asked', 'open'].includes(dateStatus(t)) || M.missesFinal(t, plan.get(t.id))));
function datesBox(list) {
  const status = t => M.missesFinal(t, plan.get(t.id)) ? 'Agreed date at risk' : dateStatus(t) === 'asked' ? 'Waiting for the team' : 'Project review needed';
  return list.length ? tableBox('Dates to agree', ['Task', 'Requested', 'Team date', 'Forecast (likely – latest)', 'Next step'], list.map(t => {
    const review = t.key && role === 'pm' && dateStatus(t) !== 'asked'
      ? '<br><button data-project-plan-task="' + esc(t.id) + '">Review in project plan</button>' : '';
    return ['<button class="link" data-task="' + esc(t.id) + '">' + esc(t.name) + '</button><small class="meta-line">' + esc(projects[t.p].name) + (t.key ? ' · ' + esc(t.key) : '') + '</small>',
      t.asked ? M.fmtIso(t.asked) : '—', t.promised ? M.fmtIso(t.promised) : '—', span(likelyEnd(t.id) - 1, plan.get(t.id).end - 1), status(t) + review];
  }), '') : '';
}
/** Visual task details: status, owner and dates, an effort bar, key numbers, people and prerequisites. */
function taskCard(t, x, actions, blocker) {
  const status = statusOf(t), owner = who(x.who), expected = effectiveWork(t), done = t.actual ?? spent(t);
  const workLeft = t.actual != null ? 0 : Math.max(0, expected - spent(t)), bufferLeft = t.actual != null ? 0 : Math.max(0, duration(t) - expected);
  const planner = role !== 'member'; // members see work done and left; buffers, estimate sources and coverage are the planners'
  const total = Math.max(1, done + workLeft + (planner ? bufferLeft : 0)), pct = n => (100 * n / total).toFixed(1) + '%';
  // Days actually worked (x.at), so pauses over Fridays or time off are not counted.
  const days = Number.isFinite(x.start) ? new Set((x.at ?? Array.from({ length: x.end - x.start }, (_, k) => x.start + k)).map(s => Math.floor(s / spd))).size : 0;
  const segments = [[done, 'spent', t.actual != null ? 'Actual' : 'Spent'], [workLeft, 'work', 'Work left'], ...(planner ? [[bufferLeft, 'buffer', 'Buffer left']] : [])];
  const avatar = w => '<span class="avatar">' + esc(who(w).initials) + '</span>';
  const deps = (t.deps ?? []).map(d => state.tasks.find(z => z.id === d)).filter(Boolean);
  const label = text => '<div class="td-label">' + text + '</div>';
  return '<div class="td" style="' + color(t.p) + '">' +
    '<div class="td-head">' + pill(status) + '<span class="td-proj"><i class="dot"></i>' + esc(projects[t.p].name) + ' / ' + esc(systems[t.s]) + '</span>' + (t.key ? '<span class="tag">' + esc(t.key) + '</span>' : '') + (t.src ? '<span class="tag src-tag">from ' + esc(t.src) + '</span>' : '') + (types[t.type] ? '<span class="tag">' + esc(types[t.type].name) + '</span>' : '') + '</div>' +
    '<div class="td-when"><div class="td-owner">' + avatar(x.who) + '<div><b>' + esc(owner.name) + '</b><small>' + esc(owner.role || 'Planned owner') + '</small></div></div><div class="td-dates"><small>Forecast</small><b>' + span(x.start, x.end - 1) + '</b><small>' + (days ? days + ' workday' + (days === 1 ? '' : 's') : t.wait ? 'Paused' : 'After its prerequisites') + '</small></div></div>' +
    (t.wait ? '<p class="wait-note"><b>Blocker</b> ' + esc(t.wait.reason) + '</p>' : '') +
    (blocker ? '<p class="note"><b>Before you can start</b> · ' + esc(blocker) + '</p>' : '') +
    dateBlock(t, x, label) +
    (t.gone ? '<p class="td-warn">No longer in the Jira filter.</p>' : '') +
    (assigneeNote(t, x) ? '<p class="td-warn">⚠ Jira assignee is ' + esc(t.assignee.name) + ', the plan says ' + esc(owner.name) + '.</p>' : '') +
    label('Effort') +
    '<div class="effort-bar" role="img" aria-label="' + segments.map(([n, , l]) => l + ' ' + hrs(n)).join(', ') + '">' + segments.filter(([n]) => n > 0).map(([n, k]) => '<span class="seg seg-' + k + '" style="width:' + pct(n) + '"></span>').join('') + '</div>' +
    '<div class="effort-legend">' + segments.map(([n, k, l]) => '<span><i class="seg-' + k + '"></i>' + l + ' ' + hrs(n) + '</span>').join('') + '</div>' +
    (planner ? '<div class="td-stats">' + [['Estimated work', hrs(t.work)], ['Planned buffer', hrs(t.buffer)]].map(([l, v]) => '<div><small>' + l + '</small><b>' + v + '</b></div>').join('') + '</div>' +
    '<p class="source">Estimate: ' + esc(t.source || '—') + '</p>' +
    label('Who can do it') + '<div class="chip-row">' + (eligible(t).map(w => '<span class="person-chip' + (w === x.who ? ' on' : '') + '">' + avatar(w) + esc(people[w].name) + '</span>').join('') || '<span class="sub">The project has no lead or backup.</span>') + '</div>' : '') +
    label('Depends on') + '<div class="chip-row">' + (deps.map(d => '<span class="dep-chip' + (d.actual != null ? ' ok' : '') + '">' + (d.actual != null ? '✓ ' : '○ ') + esc(d.name) + '</span>').join('') || '<span class="sub">Nothing — ready when its owner is free.</span>') + '</div>' +
    (t.assignee && !assigneeNote(t, x) ? '<p class="sub td-jira">Jira assignee: ' + esc(t.assignee.name) + '</p>' : '') +
    '<div class="task-actions">' + (role === 'team' ? '<button data-project="' + t.p + '">View project</button>' : '') + actions + '</div></div>';
}
function projectDetail(i) {
  if (role !== 'team') return;
  const p = projects[i];
  modal(p.name, '<p class="note">Requested by <b>' + dueText(p) + '</b> · Forecast <b>' + span(...forecast(i)) + '</b>' + (p.jiraKey ? ' · Jira ' + esc(p.jiraKey) : '') + '</p>' + noteView(i) + '<h3>System coverage</h3>' + p.systems.map(s => '<div class="detail">' + esc(systems[s]) + ' · ' + eligible({ p: i, s }).map(w => esc(people[w].name)).join(', ') + '</div>').join('') + '<h3>Scheduled tasks</h3>' + state.tasks.filter(t => t.p === i).map(t => { const x = plan.get(t.id); return '<div class="detail"><button class="link" data-task="' + t.id + '">' + esc(t.name) + '</button><small>' + esc(who(x.who).name) + ' · ' + span(x.start, x.end - 1) + '</small></div>'; }).join(''));
}
function selectField(label, key, items, value, wide = false) { return '<label class="field ' + (wide ? 'full' : '') + '">' + label + '<select name="' + key + '" id="field-' + key + '">' + options(items, value) + '</select></label>'; }
function values() { return Object.fromEntries(new FormData($('changeForm'))); }
const hourInput = (label, key, hours, min) => '<label class="field">' + label + '<input type="number" required min="' + min + '" step="' + slotH + '" max="8760" name="' + key + '" value="' + Number(hours) + '"></label>';

function changeForm(v = {}, movePanel = null) {
  const kind = v.kind || 'queued', isTask = kind === 'urgent' || kind === 'queued', p = Number(v.p ?? (role === 'pm' ? me.pmProjects[0] : active(projects)[0]?.[1]) ?? 0);
  const dates = Array.from({ length: (endWeek() + 2) * weekSlots }, (_, i) => i).filter(i => i >= M.now).map(i => [i, slotLabel(i)]);
  const dayDates = dates.filter(([i]) => i % spd === 0).map(([i]) => [i, fmt(i, { weekday: 'short', month: 'short', day: 'numeric' })]);
  const hourChoices = Array.from({ length: 20 }, (_, i) => [(i + 1) * slotH, (i + 1) * slotH + 'h']);
  const dayChoices = Array.from({ length: 60 }, (_, i) => [i + 1, (i + 1) + ' workday' + (i ? 's' : '')]);
  const footer = '<div class="actions"><button type="button" ' + (movePanel ? 'data-dismiss' : cancelTaskAction(v.taskId)) + '>Cancel</button><button class="primary" type="submit">Preview impact</button></div>';
  if (['estimate', 'finish', 'revise'].includes(kind)) {
    const t = state.tasks.find(t => t.id === v.taskId);
    const fields = kind === 'estimate' ? hourInput('Estimated hours', 'hours', v.hours ?? t.work * slotH, slotH) + hourInput('Buffer hours', 'buffer', v.buffer ?? t.buffer * slotH, 0) : hourInput(kind === 'finish' ? 'Total hours worked' : 'Expected total hours from start', 'hours', v.hours ?? effectiveWork(t) * slotH, slotH);
    taskAction(t.id, kind === 'estimate' ? 'Edit estimate and buffer' : kind === 'finish' ? 'Record finish' : 'Update expected duration', '<form id="changeForm"><input type="hidden" name="kind" value="' + kind + '"><input type="hidden" name="taskId" value="' + esc(t.id) + '"><div class="formgrid">' + fields + '</div><p class="sub">' + (kind === 'finish' ? 'Include any time you spent before pausing this task. Adjust the suggested hours to match the time you actually worked.' : 'Hours round up to ' + slotH + 'h slots. The forecast includes the work and any remaining reserve.') + '</p>' + footer + '</form>', movePanel ?? activeTaskPanel());
    return;
  }
  if (kind === 'pause' || kind === 'resume') {
    const t = state.tasks.find(t => t.id === v.taskId), x = plan.get(t.id);
    const resume = v.resumeDay ?? Math.max(t.ready, M.now);
    const field = kind === 'pause' ?
      '<label class="field full">What are you waiting for? (optional)<input name="reason" placeholder="e.g. Customer approval or system access" maxlength="200" value="' + esc(v.reason ?? t.wait?.reason ?? '') + '"></label>' +
      (t.started ? '<label class="field full">Hours spent since you last started<input type="number" min="0" step="any" max="' + x.at.length * slotH + '" required name="used" value="' + Number(v.used ?? 0) + '"><span class="hint">Leave this at 0 if you haven’t worked on this assignment since starting it.</span></label>' : '') +
      '<label class="full"><input name="shareReason" type="checkbox" ' + ((v.shareReason ?? t.wait?.shared) ? 'checked' : '') + '> Share this blocker with the project manager</label>' :
      '<p class="note">' + (movePanel?.destination === 'running' ? 'Return the task to the queue first. ' : '') +
      'Available from ' + slotLabel(resume) + '. The preview shows which column it will move to.</p>' +
      '<details><summary>Choose a later time</summary>' + selectField('Available from', 'resumeDay', dates.filter(([d]) => d >= t.ready), resume) + '</details>';
    taskAction(t.id, kind === 'pause' ? (t.wait ? 'Edit blocker' : 'Move to Waiting') : 'Return to the queue', '<form id="changeForm"><input type="hidden" name="kind" value="' + kind + '"><input type="hidden" name="taskId" value="' + esc(t.id) + '">' + (kind === 'pause' ? '<div class="formgrid">' + field + '</div>' : field) + footer + '</form>', movePanel ?? activeTaskPanel());
    return;
  }
  if (kind === 'timing') {
    const task = state.tasks.find(t => t.id === v.taskId), fixed = state.fixed.find(f => f.taskId === task.id);
    const stamp = v.stamp ?? (fixed ? M.cal.isoOfDay(Math.floor(fixed.start / spd)) : '');
    taskAction(task.id, 'Task timing', '<p>Currently planned for ' + slotLabel(plan.get(task.id).start) + '.</p><form id="changeForm"><input type="hidden" name="kind" value="timing"><input type="hidden" name="taskId" value="' + esc(task.id) + '">' + (v.prefer != null && v.prefer !== '' ? '<input type="hidden" name="prefer" value="' + esc(v.prefer) + '"><p class="source">Preferred owner: ' + esc(who(Number(v.prefer)).name) + '</p>' : '') + '<label class="field">Fixed start date (optional)<input type="date" name="stamp" min="' + settings.general.planStart + '" value="' + esc(stamp) + '"></label><p class="sub">Use an agreed date to anchor the start and share this task and date with the PM. Leave blank for flexible scheduling.</p>' + footer + '</form>', movePanel ?? activeTaskPanel());
    return;
  }
  // Rescheduling time off (`from` is the entry's current start) keeps the person and the kind of change fixed.
  const moving = kind === 'leave' && v.from != null && v.from !== '', current = moving && state.leave.find(l => l.who === Number(v.who) && l.start === Number(v.from));
  let fields = role === 'pm' ? '<input type="hidden" name="kind" value="queued">' : (role === 'member' && !isTask) || moving ? '<input type="hidden" name="kind" value="' + kind + '"><input type="hidden" name="who" value="' + (role === 'member' ? member : Number(v.who)) + '">' : isTask ? selectField('Priority', 'kind', [['queued', 'Normal: joins the queue'], ['urgent', 'Urgent: goes first']], kind, true) : selectField('Change', 'kind', [['leave', 'Mark a person away'], ...(state.tasks.some(t => t.actual == null) ? [['extend', 'Extend an existing task']] : []), ['private', 'Protect private team time']], kind, true);
  if (isTask) {
    const typeList = active(types), type = Number(v.type ?? typeList[typeList.length - 1]?.[1] ?? 0);
    const sys = projects[p]?.systems ?? [], s = sys.includes(Number(v.s)) ? Number(v.s) : sys.includes(types[type]?.system) ? types[type].system : sys[0];
    // Production adds the factor the model attaches to the task (the first noFriday one), as its finish will be divided by it.
    const prodFactor = v.production ? settings.factors.find(f => f.noFriday)?.id : null;
    const est = s == null ? null : estimate(settings, { type, p, s, factors: prodFactor != null ? [prodFactor] : [] }, state.completed, today);
    const estHours = est ? Math.max(1, toSlots(est.hours, slotH)) * slotH : slotH, estBuffer = est ? toSlots(est.buffer, slotH) * slotH : 0;
    fields += selectField('Task type', 'type', typeList.map(([a, i]) => [i, a.name]), type, true);
    fields += '<label class="field full">Task name<input required maxlength="70" name="name" value="' + esc(v.name ?? (kind === 'urgent' ? 'Urgent ' + types[type].name.toLowerCase() : types[type].name)) + '"></label>' + selectField('Project', 'p', active(projects).filter(([, i]) => role !== 'pm' || me.pmProjects.includes(i)).map(([x, i]) => [i, x.name]), p) + selectField('System', 's', sys.map(x => [x, systems[x]]), s) + selectField('Earliest start', 'start', dates, v.start ?? Math.max(periodDays()[0] * spd, M.now)) + hourInput('Estimated hours', 'hours', v.keepHours ? v.hours : estHours, slotH) + hourInput('Buffer hours', 'buffer', v.keepHours ? v.buffer : estBuffer, 0) + (settings.factors.some(f => f.noFriday) ? '<label class="full"><input name="production" id="field-production" type="checkbox"' + (v.production ? ' checked' : '') + '> Production work: never planned on a Friday</label>' : '') + (v.prefer != null && v.prefer !== '' ? '<input type="hidden" name="prefer" value="' + esc(v.prefer) + '"><input type="hidden" name="fit" value="' + esc(v.fit ?? '') + '"><p class="source full">Preferred owner: ' + esc(who(Number(v.prefer)).name) + ', from ' + slotLabel(Number(v.start)) + '</p>' + (v.fit && estHours + estBuffer > Number(v.fit) ? '<p class="td-warn full">This free time holds ' + v.fit + 'h, but the task needs ' + (estHours + estBuffer) + 'h with buffer. Work is planned as one block, so it will start later. Shorten it to fit, or check the preview.</p>' : '') : '') + '<input type="hidden" name="source" value="' + esc(est?.source ?? '') + '"><input type="hidden" name="estHours" value="' + estHours + '"><p class="source full">' + (est ? 'Suggested: ' + estHours + 'h + ' + estBuffer + 'h buffer · ' + esc(est.source) : 'Nobody on this project covers a system yet.') + '</p>';
  }
  if (kind === 'private') {
    const block = state.privateTime.find(b => b.id === v.blockId);
    fields += (block ? '<input type="hidden" name="blockId" value="' + esc(block.id) + '">' : '') +
      '<label class="field full">Private work label<input name="name" maxlength="70" required value="' + esc(v.name ?? 'Focus time') + '"></label>' +
      (role === 'member' ? '' : selectField('Team member', 'who', active(people).map(([x, i]) => [i, x.name]), v.who ?? 0, true)) +
      selectField('First protected slot', 'start', dates, v.start ?? Math.max(periodDays()[0] * spd, M.now)) + selectField('Duration', 'hours', hourChoices, v.hours ?? (v.len ? v.len * slotH : settings.general.workdayHours)) +
      (block ? '' : selectField('Repeat', 'repeat', [[1, 'Does not repeat'], ...Array.from({ length: 25 }, (_, k) => [k + 2, 'Every week, ' + (k + 2) + ' times'])], v.repeat ?? 1, true));
  }
  // Time off is counted in slots, so part of a day (a slot of a few hours) works too.
  const leaveLengths = [...Array.from({ length: spd - 1 }, (_, k) => [k + 1, hrs(k + 1)]), ...dayChoices.map(([d, l]) => [d * spd, l])];
  if (kind === 'leave') fields += (moving ? '<input type="hidden" name="from" value="' + Number(v.from) + '">' : '') + (role === 'member' || moving ? '' : selectField('Team member', 'who', active(people).map(([x, i]) => [i, x.name]), v.who ?? 0, true)) + selectField('From', 'start', spd > 1 ? dates : dayDates, v.start ?? Math.max(periodDays()[0] * spd, M.now)) + selectField('Time away', 'len', leaveLengths, v.len ?? 2 * spd) + selectField('Reason', 'reason', [['', 'Not given'], ...LEAVE_REASONS.map(r => [r, r])], v.reason ?? '', true) + '<p class="source full">Only the team manager' + (role === 'member' ? ' and you see' : ' and the person see') + ' the reason.</p>';
  if (kind === 'extend') fields += selectField('Task', 'taskId', state.tasks.filter(t => t.actual == null).map(t => [t.id, projects[t.p].name + ' · ' + t.name]), v.taskId, true) + selectField('Additional expected hours', 'hours', hourChoices, v.hours ?? slotH, true);
  const adding = isTask;
  modal(adding ? 'Add a task' : moving ? (requesting() ? 'Request new dates' : 'Reschedule time off') : kind === 'leave' && role === 'member' ? (requesting() ? 'Request time off' : 'Time off') : role === 'member' ? 'Protect time' : 'Change the plan', '<p>' + (adding ? 'Preview where it lands and what it moves before you apply it.' : current ? esc(who(current.who).name) + ' is away ' + leaveText(current) + '. Choose the new dates.' : kind === 'leave' && requesting() ? 'Preview the effect, then send the request. It counts once the team manager approves it.' : 'Preview the effect on the published schedule. You decide whether to apply it.') + '</p><form id="changeForm"><div class="formgrid">' + fields + '</div>' + footer + '</form>');
}

/** The unsaved what-if: its changes and how the milestones move against the current plan. */
function scenarioPanel() {
  const { list, summaries, next, slots } = scenario, n = list.length, moved = movedIn(slots).length;
  const head = '<section class="panel" id="scenario"><div class="section-head"><div><h2>What-if · not saved</h2><p>';
  if (!n) return head + 'Try changes with Add task or Other changes: they collect here, with how they move the milestones. The plan is not changed until you apply them.</p></div></div><div class="content"><div class="actions"><button id="discardScenario">Close what-if</button></div></div></section>';
  return head + n + ' change' + (n === 1 ? '' : 's') + ' · ' + moved + ' existing assignment' + (moved === 1 ? ' moves' : 's move') + '. The calendar and reports still show the current plan; add more changes with Add task or Other changes.</p></div></div><div class="content"><ol>' + summaries.map(x => '<li>' + esc(x) + '</li>').join('') + '</ol><h3>Milestone impact</h3>' + impact(next, slots).html +
    '<div class="actions"><button id="discardScenario">Discard what-if</button><button class="primary" id="applyScenario">Apply ' + n + ' change' + (n === 1 ? '' : 's') + '</button></div></div></section>';
}

function preview(v) {
  if ((v.kind === 'urgent' || v.kind === 'queued') && Number(v.hours) !== Number(v.estHours)) v.source = 'Entered in Delivery Hub Teams';
  formValues = v;
  // A team manager's planning change joins the open what-if scenario, so its preview builds on the scenario.
  const whatIf = role === 'team' && SCENARIO_KINDS.includes(v.kind), base = whatIf && scenario ? scenario : { next: state, slots: plan };
  draft = { ...M.makeDraft(base.next, base.slots, v), baseRev: state.rev };
  const { next, slots, summary } = draft, moved = movedIn(slots);
  const broken = next.tasks.filter(t => M.missesFinal(t, slots.get(t.id)) && !M.missesFinal(t, plan.get(t.id)));
  const brokenNote = broken.length ? '<p class="td-warn">⚠ Misses ' + (broken.length === 1 ? 'a final date' : broken.length + ' final dates') + ': ' + broken.map(t => esc(t.name) + ' (agreed ' + M.fmtIso(t.asked) + ', forecast ' + fmt(slots.get(t.id).end - 1) + ')').join('; ') + '</p>' : '';
  const panel = activeTaskPanel();
  const task = v.taskId === panel?.id ? next.tasks.find(t => t.id === v.taskId) : null;
  const inline = task ? $('taskImpact') : null, board = task && panel.board;
  const lane = board ? M.queueLane(next, slots, task) : null;
  const before = board ? laneOf(state.tasks.find(t => t.id === task.id)) : null;
  const after = board ? '<p class="note"><b>' + (lane === before ? 'Stays in ' : 'Moves to ') + queueLabels[lane] + '</b>' +
    (lane === 'upcoming' ? '<br>' + esc(M.startBlocker(next, slots, task)) : '') +
    (v.kind === 'resume' && panel.destination === 'running' && lane === 'ready' ? '<br>You can start this task from the board after saving.' : '') + '</p>' : '';
  const showPreview = (title, body, buttons) => {
    if (inline) {
      inline.innerHTML = '<h3 id="taskImpactTitle" tabindex="-1">' + title + '</h3>' + after + body;
      $('taskEditorTitle').hidden = true;
      $('changeForm').hidden = true;
      $('taskEditActions').hidden = true;
      $('dialogFooter').insertAdjacentHTML('beforeend', '<div id="taskReviewActions"><p id="taskImpactError" class="late" role="alert"></p>' +
        '<div class="actions">' + (board ? '<button data-dismiss>Cancel</button>' : '') + '<button id="editTaskChange" type="button">Edit change</button>' + buttons + '</div></div>');
      inline.hidden = false;
      $('body').scrollTop = 0;
      $('taskImpactTitle').focus();
    } else {
      const edit = role === 'team' ? '<button id="editChange">Edit change</button>' : '';
      modal(title, body);
      $('dialogFooter').innerHTML = '<div class="actions">' + edit + '<button data-dismiss>Discard</button>' + buttons + '</div>';
      $('dialogTitle').focus();
    }
  };
  const boardSaveLabel = { pause: before === 'waiting' ? 'Save blocker' : 'Move to Waiting', resume: 'Return to queue', finish: 'Record finish', timing: 'Save date' };
  const save = '<button class="primary" id="apply">' + (board ? boardSaveLabel[v.kind] ?? 'Save change' : inline ? 'Save change' : 'Apply change') + '</button>';
  if (role === 'member') {
    const own = moved.filter(t => plan.get(t.id).who === member || slots.get(t.id).who === member);
    const assignments = own.map(t => '<div class="detail">' + esc(projects[t.p].name) + ' · ' + esc(t.name) + '<small>' + span(plan.get(t.id).start, plan.get(t.id).end - 1) + ' → ' + span(slots.get(t.id).start, slots.get(t.id).end - 1) + '</small></div>').join('');
    showPreview('Change preview', '<p>' + esc(summary) + '</p>' + brokenNote + (own.length ?
      previewDetails(own.length + (own.length === 1 ? ' of your assignments changes' : ' of your assignments change'), assignments) : '<p class="note">None of your assignments move.</p>'),
      requesting() && v.kind === 'leave' ? '<button class="primary" id="apply">Send request</button>' : save);
    return;
  }
  const changed = impact(next, slots);
  const newTask = next.tasks.length > base.next.tasks.length ? next.tasks[next.tasks.length - 1] : null;
  const more = whatIf && (scenario?.list.length ?? 0) < 20;
  const buttons = whatIf && scenario ? (more ? '<button class="primary" id="addScenario">Add to what-if</button>' : '<span class="sub">A scenario holds up to 20 changes.</span>') : (more ? '<button id="addScenario">Start what-if</button>' : '') + save;
  const desc = x => who(x.who).short + ' · ' + span(x.start, x.end - 1);
  const newRow = newTask ? '<div class="detail"><b>New assignment</b>' + esc(desc(slots.get(newTask.id))) + '</div>' : '';
  const milestones = changed.count ? previewDetails(changed.count + (changed.count === 1 ? ' milestone moves' : ' milestones move'), changed.html) : '<p class="note">No milestones move.</p>';
  const assignments = moved.length ? previewDetails(moved.length + (moved.length === 1 ? ' existing assignment changes' : ' existing assignments change'),
    moved.map(t => '<div class="detail"><b>' + esc(projects[t.p].name) + ' · ' + esc(t.name) + '</b><small>' + esc(desc(plan.get(t.id))) + ' → ' + esc(desc(slots.get(t.id))) + '</small></div>').join('')) : '<p class="note">No existing assignments change.</p>';
  const scenarioContext = base === scenario ? '<p class="sub">Includes the ' + scenario.list.length + ' change' + (scenario.list.length === 1 ? '' : 's') + ' already in this scenario.</p>' : '';
  showPreview(base === scenario ? 'Scenario preview' : 'Change preview', '<p>' + esc(summary) + '</p>' + scenarioContext +
    brokenNote + newRow + milestones + assignments, buttons);
}
const previewDetails = (label, html) => '<details class="note preview-details"><summary>' + esc(label) + '</summary>' + html + '</details>';

function editTaskChange() {
  draft = null;
  formValues = null;
  $('taskImpact').hidden = true;
  $('taskImpact').replaceChildren();
  $('taskReviewActions').remove();
  $('taskEditActions').hidden = false;
  $('changeForm').hidden = false;
  $('taskEditorTitle').hidden = false;
  $('body').scrollTop = 0;
  $('taskEditorTitle').focus();
}

/** Confirm the asked date, or propose another one (written to the Jira Team date in live mode). */
async function answerDate(taskId, date, note = '', form) {
  if (busy) return;
  const panel = activeTaskPanel();
  busy = true;
  const submit = submitButton(form);
  if (submit) submit.disabled = true;
  try {
    const ws = await call('answerDate', { taskId, date, note, demo: demoCtx(), range: periodRange() });
    useWorkspace(ws);
    finishAction(panel, 'Team date saved.' + (ws.warning ? ' ' + ws.warning : ''));
  } catch (e) {
    if (e.code === 'stale') await load();
    if (form?.isConnected) form.querySelector('[role="alert"]').textContent = e.message;
    else if (panel && activeTaskPanel() === panel) taskDetail(panel.id, e.message, true);
    else modal('Date not saved', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>');
  } finally { busy = false; if (submit) submit.disabled = false; }
}
function proposeDate(id) {
  const t = state.tasks.find(t => t.id === id), x = plan.get(id);
  const suggest = Number.isFinite(x.end) ? M.cal.isoOfDay(Math.floor((x.end - 1) / spd)) : t.asked || today;
  taskAction(id, 'Propose a date', '<p>' + (t.asked ? 'Asked for ' + M.fmtIso(t.asked) + '. ' : 'No date asked yet. ') + (Number.isFinite(x.end) ? 'Forecast: likely ' + fmt(likelyEnd(id) - 1) + ', latest ' + fmt(x.end - 1) + '.' : '') + '</p><form id="dateForm" data-date-task="' + esc(id) + '"><label class="field">Date you can commit to<input type="date" name="date" required value="' + esc(suggest) + '"></label><label class="field">Why (optional, shown to the project manager)<input name="note" maxlength="300"></label><p class="sub">The date is agreed when the project manager publishes the same finish in Jira.</p><p class="late" role="alert"></p><div class="actions"><button type="button" ' + cancelTaskAction(id) + '>Cancel</button><button type="submit" class="primary">Propose date</button></div></form>');
}
document.addEventListener('submit', e => {
  if (e.target.id !== 'dateForm') return;
  e.preventDefault();
  const f = new FormData(e.target);
  answerDate(e.target.dataset.dateTask, f.get('date'), f.get('note'), e.target);
});
async function pushToJira(taskId, field) {
  if (busy) return;
  const panel = activeTaskPanel();
  busy = true;
  try { useWorkspace(await call('pushToJira', { taskId, field, range: periodRange() })); finishAction(panel, 'Jira assignee updated.'); }
  catch (e) {
    if (panel && activeTaskPanel() === panel) taskDetail(panel.id, e.message, true);
    else modal('Jira was not updated', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>');
  }
  finally { busy = false; }
}
let noticeTimer;
/** Shown on the timesheet and reports when Jira had more work logs than Delivery Hub Teams reads for the period. */
const cutNote = () => (logsWarning ? '<p class="late">' + esc(logsWarning) + '</p>' : '');
function announce(text) {
  $('notice').textContent = text || '';
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => { $('notice').textContent = ''; }, 6000);
}

$('modal').addEventListener('close', () => {
  if ($('modal').open) return;
  draft = null;
  formValues = null;
  if (!taskPanel) return;
  const { id, opener } = taskPanel;
  taskPanel = null;
  const trigger = opener?.isConnected ? opener : [...$('view').querySelectorAll('[data-task]')].find(button => button.dataset.task === id);
  const collapsed = trigger?.closest('details:not([open])');
  if (collapsed) collapsed.open = true;
  trigger?.focus();
});
$('modal').addEventListener('cancel', e => {
  if (busy) e.preventDefault();
  else if (activeTaskPanel()?.editing && !taskPanel.board) {
    e.preventDefault();
    taskDetail(taskPanel.id);
  }
});
$('modal').addEventListener('click', e => {
  if (busy) { e.preventDefault(); e.stopPropagation(); }
}, true);
$('close').onclick = () => { if (!busy) $('modal').close(); };
$('simulate').onclick = () => (role === 'member' ? (tab === 'schedule' ? changeForm({ kind: 'private', who: member }) : logForm()) : changeForm());
$('whatIf').onclick = () => { scenario = replay([]); render(); announce('What-if started. Nothing is saved until you apply it.'); };
$('otherChanges').onclick = () => changeForm({ kind: 'leave', ...(role === 'member' ? { who: member } : {}) });
$('reset').onclick = () => modal('Reset sample plan?', '<p>This restores the original assignments and time off and removes the changes you applied to the demo. For Jira administrators it also restores the demo settings, with every feature set up.</p><div class="actions"><button data-dismiss>Cancel</button><button id="confirmReset" class="primary">Reset demo</button></div>');
$('settingsLink').onclick = () => { location.hash = 'settings'; };
$('sapLink').onclick = () => { location.hash = 'sap'; };
// Back from settings (same page, no reload): people, projects or the team may have changed, so drop what indexes into them and read the plan again.
addEventListener('hashchange', () => { if (inPlanner()) { scenario = null; personFilter = 'all'; filter = 'all'; load(); } });
$('refresh').onclick = async () => {
  $('refresh').disabled = true; announce('Reading Jira…');
  try { useWorkspace(await call('refresh', { range: periodRange() })); render(); announce('Refreshed from Jira.' + (state.unmapped.length ? ' ' + state.unmapped.length + ' issues need mapping in Delivery Hub Teams settings.' : '')); }
  catch (e) { announce(''); modal('Jira refresh failed', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
  finally { $('refresh').disabled = false; }
};
for (const k of Object.keys(pageInfo)) $(k + 'Tab').onclick = () => { tab = k; announce(''); render(); };
document.addEventListener('change', e => {
  const id = e.target.id;
  if (id === 'filter') { filter = e.target.value; render(); }
  // Switching priority keeps what was entered; another kind of change starts a fresh form.
  if (id === 'field-kind') { const v = values(); delete v.name; changeForm(['urgent', 'queued'].includes(v.kind) ? v : { kind: v.kind }); }
  // Type, project, system or production changes recompute the suggested estimate.
  if (id === 'field-type') { const v = values(); delete v.name; changeForm(v); }
  if (id === 'field-p') { const v = values(); delete v.s; changeForm(v); }
  if (id === 'field-s' || id === 'field-production') changeForm(values());
  if (id === 'personFilter') { personFilter = e.target.value; render(); }
  if (id === 'sourceFilter') { sourceFilter = e.target.value; render(); }
  if (id === 'releaseFilter') { releaseFilter = e.target.value; render(); }
  if (id === 'periodMode') {
    const mode = e.target.value;
    // Keep today in view when it is; otherwise centre on the middle of what was shown (so a week switches to the month it mostly falls in).
    const middle = isoAdd(period.from, Math.floor((Date.parse(period.to) - Date.parse(period.from)) / DAY / 2));
    if (mode === 'custom') { period = { ...period, mode }; render(); } else { setPeriod(mode, mode !== 'month' && inPeriod(anchorDay()) ? anchorDay() : middle); load(); }
  }
  if (id === 'pmCal') { pmCal = e.target.value; render(); }
  if (id === 'accuracyBy') { accuracyBy = e.target.value; render(); }
  if (id === 'horizon') { horizon = Number(e.target.value); render(); }
  if (id === 'capMonth') { capMonth = Number(e.target.value); render(); }
  if (id === 'teamPick' && location.hash !== '#settings') {
    session.team = e.target.value;
    try { sessionStorage.setItem('relay.team', session.team); } catch {}
    booted = false; scenario = null; tab = 'home'; personFilter = 'all'; filter = 'all'; announce(''); load();
  }
  if (id === 'pmProject') { pmProject = Number(e.target.value); announce(''); render(); }
});
// A click anywhere on a table row opens the item named in it (not while selecting text).
document.addEventListener('click', e => {
  if (e.target.closest('button,a,input,select,label') || String(getSelection())) return;
  e.target.closest('.data tbody tr')?.querySelector('button.link,button.project')?.click();
});
document.addEventListener('submit', e => {
  if (e.target.id !== 'changeForm') return;
  e.preventDefault();
  if (busy) return;
  if ($('formError')) $('formError').textContent = '';
  try { preview(values()); } catch (err) {
    let msg = $('formError');
    if (!msg) { msg = document.createElement('p'); msg.id = 'formError'; msg.className = 'late'; msg.setAttribute('role', 'alert'); e.target.prepend(msg); }
    msg.textContent = err.message;
  }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-back-task') && activeTaskPanel()) {
    taskDetail(taskPanel.id);
    return;
  }
  if (b.dataset.projectPlanTask && role === 'pm') {
    b.disabled = true;
    try {
      const { path } = await call('projectPlanLink', { taskId: b.dataset.projectPlanTask });
      await openLink(path);
    } catch (e) { announce(e.message); }
    finally { b.disabled = false; }
    return;
  }
  if (b.hasAttribute('data-dismiss')) $('modal').close();
  if (b.dataset.moveTask) {
    const task = state.tasks.find(t => t.id === b.dataset.moveTask);
    if (task && canMove(task)) openBoardMove(task, b.dataset.moveDestination ?? null, b);
  }
  if (b.dataset.moveTo && activeTaskPanel()?.board) {
    const task = state.tasks.find(t => t.id === taskPanel.id);
    if (task && canMove(task)) openBoardMove(task, b.dataset.moveTo, taskPanel.opener);
  }
  if (b.hasAttribute('data-confirm-start') && activeTaskPanel()?.board) {
    const task = state.tasks.find(t => t.id === taskPanel.id);
    const error = $('taskImpactError');
    if (task && canMove(task)) send({ kind: 'start', taskId: task.id, baseRev: taskPanel.baseRev }, 'Started ' + task.name + '. Moved to In progress.', { error });
  }
  if (b.dataset.task) taskDetail(b.dataset.task);
  if (role === 'team' && b.dataset.previewPriority) rankTo(b.dataset.previewPriority, b.dataset.beforeTask);
  if (b.dataset.issue) openIssue(b.dataset.issue);
  if (b.dataset.openLink) openLink(b.dataset.openLink);
  if (b.dataset.project !== undefined) projectDetail(+b.dataset.project);
  if (b.id === 'editChange') changeForm({ ...formValues, keepHours: true });
  if (b.id === 'editTaskChange') editTaskChange();
  if (b.dataset.shift) { shiftPeriod(Number(b.dataset.shift)); load(); }
  if (b.id === 'periodToday') { setPeriod(period.mode === 'custom' ? 'week' : period.mode, anchorDay()); load(); }
  if (b.id === 'periodApply') {
    const from = $('periodFrom').value, to = $('periodTo').value;
    if (!from || !to || to < from) return announce('Choose a start date before the end date.');
    if ((Date.parse(to) - Date.parse(from)) / DAY + 1 > MAX_DAYS) return announce('Choose a period of at most ' + MAX_DAYS + ' days.');
    period = { mode: 'custom', from, to }; load();
  }
  if (b.id === 'more') { showAll = !showAll; render(); }
  if (b.dataset.leaveStart !== undefined) {
    const w = Number(b.dataset.leaveWho), l = state.leave.find(l => l.who === w && l.start === Number(b.dataset.leaveStart));
    const ids = 'data-who="' + w + '" data-from="' + l.start + '"';
    const ask = requesting();
    modal('Time off', '<p class="note"><b>' + esc(who(w).name) + (l.reason ? ' · ' + esc(l.reason) : '') + '</b><br>' + leaveText(l) + '</p><p>Work is planned around this time. Moving or removing it reschedules the affected tasks' + (ask ? ', once the team manager approves.' : '.') + '</p><div class="actions"><button data-release-leave ' + ids + '>' + (ask ? 'Request removal' : 'Remove time off') + '</button><button class="primary" data-edit-leave ' + ids + '>' + (ask ? 'Request new dates' : 'Reschedule') + '</button></div>');
  }
  if (b.hasAttribute('data-edit-leave')) { const l = state.leave.find(l => l.who === Number(b.dataset.who) && l.start === Number(b.dataset.from)); changeForm({ kind: 'leave', who: l.who, from: l.start, start: l.start, len: l.len, reason: l.reason ?? '' }); }
  if (b.hasAttribute('data-release-leave')) {
    const who = Number(b.dataset.who), from = Number(b.dataset.from);
    requesting() ? send({ kind: 'requestLeave', v: { who, from, remove: true } }, 'Request sent. The team manager will approve or decline it.') : send({ kind: 'releaseLeave', who, start: from }, 'Time off removed.');
  }
  if (b.dataset.reviewRequest) reviewRequest(b.dataset.reviewRequest);
  for (const k of ['approve', 'decline', 'cancel']) if (b.dataset[k + 'Request']) send({ kind: k + 'Request', id: b.dataset[k + 'Request'] }, { approve: 'Time off approved.', decline: 'Request declined.', cancel: 'Request cancelled.' }[k]);
  if (b.id === 'undoLast') modal('Undo the last change?', '<p class="note">' + esc(undo) + '</p><p>The plan goes back to how it was before it. Anything already written to Jira (work logs, statuses, comments) stays as it is.</p><div class="actions"><button data-dismiss>Cancel</button><button class="primary" id="confirmUndo">Undo change</button></div>');
  if (b.id === 'confirmUndo') runUndo();
  if (b.id === 'rulesLink') modal('How planning works', rulesHtml(settings, timeInJira));
  if (b.id === 'addScenario' && draft) {
    const panel = activeTaskPanel();
    scenario = replay([...(scenario?.list ?? []), formValues]);
    finishAction(panel, 'Added to the what-if scenario. Apply the scenario to update the plan.');
  }
  if (b.id === 'discardScenario') { scenario = null; render(); announce('What-if closed. The plan is unchanged.'); }
  if (b.id === 'applyScenario' && scenario) {
    // Cleared first so the new workspace is not replayed on top of itself; restored if the change fails.
    const list = scenario.list;
    scenario = null;
    send({ kind: 'scenario', list, baseRev: state.rev }, 'Scenario applied. The schedule and milestone forecasts are updated.').then(ok => { if (!ok && !scenario) { scenario = replay(list); render(); } });
  }
  if (b.id === 'apply' && draft) {
    if (requesting() && formValues.kind === 'leave') return send({ kind: 'requestLeave', v: formValues }, 'Request sent. The team manager will approve or decline it.');
    const error = $('taskImpactError'), label = b.textContent;
    b.textContent = 'Saving…';
    const message = activeTaskPanel()?.board && formValues.kind === 'finish' ? 'Task finished and moved to Done.' :
      error ? 'Task updated. The forecast reflects your change.' : undefined;
    try { await send({ kind: 'draft', v: formValues, baseRev: draft.baseRev }, message, { error }); }
    finally { b.textContent = label; }
  }
  if (b.id === 'confirmReset') { tab = 'home'; personFilter = 'all'; filter = 'all'; showAll = false; booted = false; send({ kind: 'reset' }, 'Sample plan restored.'); }
});

function noteView(i) {
  const note = state.notes[i] || '';
  return '<h3>Shared project note</h3>' + (note ? '<p class="context-note">' + esc(note) + '</p>' : '') + '<button data-note="' + i + '">' + (note ? 'Edit note' : 'Add a note') + '</button>';
}
/** Calendar header for project managers: all their projects or one, and a way to add a task. */
function pmCalendarHeader() {
  const mine = me.pmProjects.filter(i => projects[i] && !projects[i].archived);
  if (!mine.length) return '<p class="empty">No projects are assigned to you yet. Ask a Jira administrator to add them in Delivery Hub Teams settings.</p>';
  if (pmCal !== 'all' && !mine.includes(Number(pmCal))) pmCal = 'all';
  return '<div class="queue-tools"><label>Projects <select id="pmCal">' + options([['all', 'All my projects'], ...mine.map(i => [i, projects[i].name])], pmCal) + '</select></label><button id="addQueued">＋ Add task</button></div>' + board();
}
/** Project picker for project managers, shared by the outlook and calendar. */
function pmHeader() {
  const mine = me.pmProjects.filter(i => projects[i] && !projects[i].archived);
  if (!mine.length) return '<p class="empty">No projects are assigned to you yet. Ask a Jira administrator to add them in Delivery Hub Teams settings.</p>';
  return '<div class="queue-tools"><label>Project <select id="pmProject">' + options(mine.map(i => [i, projects[i].name]), pmProject) + '</select></label><span class="sub">Contact · ' + esc(who(projects[pmProject]?.lead).name) + '</span></div>';
}
function pmView() {
  const p = projects[pmProject];
  if (!p) return '<p class="empty">No projects are assigned to you yet. Ask a Jira administrator to add them in Delivery Hub Teams settings.</p>';
  const [low, high] = forecast(pmProject);
  const fixed = state.fixed.map(f => ({ f, t: state.tasks.find(t => t.id === f.taskId) })).filter(x => x.t?.p === pmProject);
  const blockers = state.tasks.filter(t => t.p === pmProject && t.wait?.shared).map(t => '<p class="wait-note">' + esc(t.wait.reason) + '</p>').join('');
  const dates = fixed.length ? fixed.map(({ f, t }) => '<div class="detail">' + esc(t.name) + ' · <b>' + fmt(f.start) + '</b>' + (!Number.isFinite(plan.get(t.id).end) || plan.get(t.id).late ? ' · At risk' : '') + '</div>').join('') : '<p class="sub">No fixed starts recorded.</p>';
  const risk = !Number.isFinite(high) ? 'Awaiting input' : low > p.due ? 'Forecast runs late' : high > p.due ? 'At risk' : 'On track';
  const tone = !Number.isFinite(high) || (high > p.due && low <= p.due) ? ' tone-waiting' : low > p.due ? ' tone-late' : '';
  const tasks = state.tasks.filter(t => t.p === pmProject);
  const logged = logsInPeriod().filter(e => e.p === pmProject);
  const header = pmHeader();
  const outlook = '<section class="focus-card' + tone + '"><div class="focus-label">' + risk + '</div><div class="focus-content"><small>' + esc(p.name) + ' milestone</small><h2>' + span(low, high) + '</h2><p>Requested by ' + dueText(p) + (Number.isFinite(low) && low > p.due ? ' · ' + daysLate(low, p.due) + ' workdays beyond target' : Number.isFinite(high) && high > p.due ? ' · on time only if the buffers are not needed' : '') + (low !== high && Number.isFinite(high) ? ' · Likely ' + fmt(low) + ', latest ' + fmt(high) : '') + '</p></div></section>';
  const effort = '<section class="panel summary-card"><div class="section-head"><h2>Project time</h2><small>' + periodLabel() + '</small></div><div class="time-large">' + hours(sumTime(logged)) + '</div><div class="sub">Recorded on ' + esc(p.name) + '</div><button class="link" data-page="report">Open project report →</button></section>';
  return header + '<div class="dash-pair">' + outlook + effort + '</div>' + datesBox(datesToAgree(tasks.filter(t => me.demo || t.key))) + releaseStrip(pmProject) + '<section class="panel"><div class="section-head"><h2>Delivery details</h2><span class="sub">' + tasks.filter(t => t.actual != null).length + ' of ' + tasks.length + ' tasks completed</span></div><div class="content"><div class="effort-bar" aria-hidden="true"><span class="seg-work" style="width:' + (tasks.length ? 100 * tasks.filter(t => t.actual != null).length / tasks.length : 0) + '%"></span></div><h3>Fixed starts</h3>' + dates + (blockers ? '<h3>Help needed</h3>' + blockers : '') + noteView(pmProject) + '</div></section>' +
    tableBox('Tasks', ['Task', 'Owner', 'Forecast', 'State'], tasks.map(t => { const x = plan.get(t.id); return ['<button class="link" data-task="' + t.id + '">' + esc(t.name) + '</button><small class="meta-line">' + esc(systems[t.s]) + '</small>', esc(who(x.who).name), span(x.start, x.end - 1), pill(statusOf(t))]; }), 'No tasks planned for this project yet.');
}
$('role').onchange = () => {
  role = $('role').value; restoreView();
  try { sessionStorage.setItem('relay.preview.role', role); } catch {}
  announce(''); $('body').replaceChildren(); render();
};
document.addEventListener('submit', event => {
  if (event.target.id !== 'noteForm') return;
  event.preventDefault();
  send({ kind: 'note', p: Number(event.target.dataset.projectIndex), text: $('sharedNote').value }, 'Shared project note saved.');
});
document.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.hasAttribute('data-note')) {
    const i = Number(button.dataset.note);
    modal(projects[i].name + ' · Shared project note', '<form id="noteForm" data-project-index="' + i + '"><label class="field">Visible to the team and PM<textarea rows="4" id="sharedNote" maxlength="800">' + esc(state.notes[i] || '') + '</textarea></label><p class="sub">This is context for planning. Saving it leaves the schedule as it is.</p><div class="actions"><button data-dismiss type="button">Cancel</button><button class="primary">Save note</button></div></form>');
  }
  if (button.dataset.freeWho !== undefined) {
    const w = Number(button.dataset.freeWho), mine = role === 'pm' ? me.pmProjects : active(projects).map(([, i]) => i);
    const p = (role === 'pm' && pmCal !== 'all' ? Number(pmCal) : null) ?? mine.find(i => projects[i].lead === w || projects[i].back === w) ?? mine[0];
    changeForm({ kind: 'queued', p, start: button.dataset.freeStart, prefer: w, fit: button.dataset.freeHours });
  }
  if (button.id === 'addQueued') changeForm({ kind: 'queued', ...(role === 'pm' && pmCal !== 'all' ? { p: Number(pmCal) } : {}) });
  if (role === 'pm') return;
  for (const op of ['estimate', 'finish', 'revise', 'pause', 'resume']) if (button.dataset[op]) changeForm({ kind: op, taskId: button.dataset[op] });
  if (button.dataset.start) send({ kind: 'start', taskId: button.dataset.start });
  if (button.dataset.timing && role === 'team') changeForm({ kind: 'timing', taskId: button.dataset.timing });
  const id = button.dataset.private || button.dataset.editPrivate || button.dataset.releasePrivate || button.dataset.releaseSeries;
  if (!id) return;
  const b = state.privateTime.find(block => block.id === id);
  const mine = role === 'team' || b.who === member;
  if (button.dataset.private) modal('Private team time', '<p class="note"><b>' + esc(b.name) + '</b><br>' + esc(who(b.who).name) + ' · ' + span(b.start, b.start + b.len - 1) + '</p><p>This time belongs to the team. The PM sees project forecasts and customer coordination only.</p>' + (mine ? '<div class="actions">' + (b.series ? '<button data-release-series="' + id + '">Release this and later weeks</button>' : '') + '<button data-release-private="' + id + '">Release time</button><button class="primary" data-edit-private="' + id + '">Edit private block</button></div>' : ''));
  if (button.dataset.editPrivate) changeForm({ ...b, kind: 'private', blockId: id });
  if (button.dataset.releasePrivate) send({ kind: 'releasePrivate', id }, 'Private time released.');
  if (button.dataset.releaseSeries) send({ kind: 'releasePrivate', id, later: true }, 'Private time released from ' + fmt(b.start) + ' on.');
});

function hours(minutes) { const whole = Math.floor(minutes / 60), part = minutes % 60; return part ? (whole ? whole + 'h ' : '') + part + 'm' : whole + 'h'; }
function weekdayName(iso) { return new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }); }
function logsInPeriod() { return state.logs.filter(e => inPeriod(e.date)); }
function sumTime(entries) { return entries.reduce((n, e) => n + e.minutes, 0); }
function tableBox(title, headers, rows, empty, id = '', tools = '') {
  return '<section class="panel"' + (id ? ' id="' + id + '"' : '') + '><div class="section-head"><h2>' + title + '</h2>' + tools + '</div>' + (rows.length ? '<div class="scroll"><table class="data"><thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(v => '<td>' + v + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>' : '<p class="empty">' + empty + '</p>') + '</section>';
}
/** Headline numbers: [label, value, tone ('bad' | 'warn' | ''), id of the section it jumps to, share meter]. */
function metrics(items) { return '<div class="metrics" style="--n:' + items.length + '">' + items.map(([label, value, tone = '', jump, meter = '']) => (jump ? '<button data-jump="' + jump + '"' : '<div') + ' class="' + tone + '"><small>' + label + '</small><strong>' + value + '</strong>' + meter + (jump ? '</button>' : '</div>')).join('') + '</div>'; }
/** Share meter for a stat tile: a bar filled to part / whole, with `caption` naming the whole. */
const meter = (part, whole, caption) => (whole > 0 ? '<span class="meter" style="--w:' + Math.round(100 * Math.min(1, part / whole)) + '%"><i></i><small>' + caption + '</small></span>' : '');
/** Hours with a bar showing their share of the largest value in the table. */
function hoursBar(minutes, max, p) { return '<span class="hbar" style="--w:' + (max ? Math.round(100 * minutes / max) : 0) + '%;' + (p == null ? '' : color(p)) + '"><span>' + hours(minutes) + '</span><i></i></span>'; }
// Every entry is project work, internal work or time off taken (logged on the time-off issues).
const isOff = e => e.absence != null, isProject = e => e.p != null, isInternal = e => e.p == null && !isOff(e);
const offLabel = e => 'Time off' + (e.absence ? ' · ' + e.absence : '');
/** Headline numbers for a list of entries; time off only when there is some or it is recorded. */
const timeStats = (entries, total) => {
  const all = sumTime(entries), part = (label, f) => { const n = sumTime(entries.filter(f)); return [label, hours(n), '', '', meter(n, all, Math.round(100 * n / all) + '% of recorded')]; };
  return metrics([[total, hours(all)], part('Project work', isProject), part('Internal work', isInternal), ...(settings.general.absenceToJira || entries.some(isOff) ? [part('Time off', isOff)] : [])]);
};
function projectTotals(entries) {
  const sums = new Map();
  for (const e of entries) { const k = isOff(e) ? 'off' : e.p; sums.set(k, (sums.get(k) || 0) + e.minutes); }
  const max = Math.max(0, ...sums.values());
  return [...sums].sort((a, b) => b[1] - a[1]).map(([p, n]) => [p === 'off' ? 'Time off' : p == null ? 'Internal work' : esc(projects[p]?.name ?? 'Archived project'), hoursBar(n, max, typeof p === 'number' ? p : null)]);
}
function memberHome() {
  const mine = state.tasks.filter(t => plan.get(t.id).who === member).sort((a, b) => a.rank - b.rank);
  const open = mine.filter(t => t.actual == null);
  const { next, decision, gap } = recommendWork(M, state, plan, member);
  const focus = next?.task ?? open.find(t => t.wait);
  const entries = logsInPeriod().filter(e => e.who === member);
  let focusCard = '<p class="empty">No active or ready assignment. Review your upcoming work below.</p>';
  let title = 'What to do next';
  if (focus) {
    const x = plan.get(focus.id);
    title = focus.started ? 'Continue in progress' : focus.wait ? 'Waiting' : next.decision === 'incident' ? 'Critical ticket' : x.start >= M.now + spd ? 'Scheduled next' : 'Recommended next';
    const why = focus.wait ? focus.wait.reason : nextWorkReason(next);
    focusCard = '<div class="focus-content"><small>' + esc(projects[focus.p].name) + ' / ' + esc(systems[focus.s]) + '</small><h2>' + esc(focus.name) + '</h2><p>' + esc(why) + '</p>' +
      (focus.wait ? '' : '<p>' + span(x.start, x.end - 1) + ' · about ' + hrs(effectiveWork(focus)) + ' of work</p>') +
      '<div class="row"><button data-task="' + esc(focus.id) + '">Open task →</button>' +
      (focus.started && (!timeInJira || focus.key) ? '<button data-log-task="' + esc(focus.id) + '">Log time</button>' : '') + '</div></div>';
  }
  const rows = open.filter(t => t !== focus).map(t => [esc(projects[t.p].name), '<button class="link" data-task="' + t.id + '">' + esc(t.name) + '</button><small class="meta-line">' + esc(systems[t.s]) + '</small>', span(plan.get(t.id).start, plan.get(t.id).end - 1), pill(statusOf(t))]);
  // Members keep working in Jira; this page only shows them their plan.
  const hint = timeInJira ? '<p class="sub">Keep working in Jira as usual: time you log on an issue there shows up here, and each issue’s Team plan panel shows when it is planned' + (settings.general.teamDateField ? ' and lets you confirm its date' : '') + '.</p>' : '';
  const review = decision ? tableBox('Needs a scheduling decision', ['Task', 'Reason', ''], [[
    esc(decision.task.name), esc(reviewReason(decision)),
    '<button data-task="' + esc(decision.task.id) + '">Open task</button>'
  ]], '') : '';
  const shortFix = gap ? tableBox('Possible use of open time', ['Task', 'Open time', ''], [[
    esc(gap.task.name), esc(hrs(gap.length) + ' with buffer from ' + slotLabel(gap.start) + '. Ask the team manager to review moving it.'),
    '<button data-task="' + esc(gap.task.id) + '">Open task</button>'
  ]], '') : '';
  return hint + review + '<div class="dash-pair"><section class="focus-card' + (focus?.wait ? ' tone-waiting' : '') + '"><div class="focus-label">' + title + '</div>' + focusCard + '</section><section class="panel summary-card"><div class="section-head"><h2>My timesheet</h2><small>' + periodLabel() + '</small></div><div class="time-large">' + hours(sumTime(entries)) + '</div><div class="sub">Recorded in this period</div><button class="link" data-page="sheet">Open timesheet →</button></section></div>' +
    shortFix + datesBox(datesToAgree(open)) + tableBox('My other assignments', ['Project', 'Task and system', 'Forecast', 'State'], rows, 'Your queue is clear.');
}

function nextWorkReason({ task, assignment, decision, fixedStart, stream }) {
  if (decision === 'incident') return 'This troubleshooting ticket has a critical priority and is next in the plan.';
  if (task.started) return 'Keep the current assignment moving.';
  if (fixedStart != null) return 'This work has a confirmed start on ' + slotLabel(assignment.start) + '.';
  if (dateStatus(task) === 'final') {
    const tight = (M.cal.dayIndex(task.asked) + 1) * spd - assignment.end <= spd;
    return 'The agreed finish is ' + M.fmtIso(task.asked) + (tight ? ' and the forecast leaves little room to delay.' : '.');
  }
  if (stream === 'support') return 'Customer support is next in your plan. Check the customer window before starting.';
  if (stream === 'troubleshooting') return 'This ticket has the next available work block, including its estimate and buffer.';
  if (state.tasks.some(other => other.actual == null && other.deps.includes(task.id))) return 'Finishing this assignment unblocks other planned work.';
  return 'This is your next planned project block.';
}

function reviewReason({ task, decision, blocked, fixedStart }) {
  if (decision === 'incident') return blocked ? 'Critical ticket with an unresolved blocker. Review how to unblock or cover it.'
    : 'Critical ticket. Check who can respond and which commitments would move.';
  if (decision === 'fixed') return 'The confirmed start on ' + slotLabel(fixedStart) + ' is at risk. Review coverage and prerequisites.';
  return 'The forecast misses the agreed finish on ' + M.fmtIso(task.asked) + '.';
}

function schedulingDecisions() {
  const reviews = reviewWork(M, state, plan);
  if (!reviews.length) return '';
  const rows = items => items.map(entry => {
    const { task, assignment, before } = entry;
    const open = '<button class="link" data-task="' + esc(task.id) + '">' + esc(task.name) + '</button>';
    const action = before
      ? '<button data-preview-priority="' + esc(task.id) + '" data-before-task="' + esc(before) + '">Preview priority change</button>'
      : '<button data-task="' + esc(task.id) + '">Review task</button>';
    return [open + '<small class="meta-line">' + esc(projects[task.p].name) + '</small>', esc(who(assignment.who).name), esc(reviewReason(entry)), action];
  });
  const headings = ['Task', 'Planned for', 'Reason', ''];
  const additional = reviews.length > 5 ? '<details class="panel"><summary>Show ' + (reviews.length - 5) + ' more scheduling decisions</summary>' + tableBox('More scheduling decisions', headings, rows(reviews.slice(5)), '') + '</details>' : '';
  return tableBox('Scheduling decisions', headings, rows(reviews.slice(0, 5)), '') + additional;
}
/** One entry per slot from `start`: 'work:<project>', 'buffer:<project>', protected, away, off or free. */
const loadSlots = (start, count, person) => slotKinds(M, state, plan, person, start, count);
/** Text when Jira says someone else is assigned than the person Delivery Hub Teams plans; '' when they agree or nobody is assigned. */
function assigneeNote(t, x) {
  if (!t.assignee || !Number.isFinite(x?.start)) return '';
  const p = people[x.who];
  return p && (t.assignee.id ? t.assignee.id === p.accountId : t.assignee.name === p.name) ? '' : 'Jira assignee: ' + t.assignee.name;
}
function managerHome() {
  const differs = state.tasks.map(t => [t, plan.get(t.id)]).filter(([t, x]) => t.actual == null && assigneeNote(t, x));
  const [d0, d1] = periodDays(), nd = Math.max(0, d1 - d0 + 1), team = active(people), loads = team.map(([, i]) => loadSlots(d0 * spd, nd * spd, i));
  const waiting = state.tasks.filter(t => t.wait), late = projects.filter((p, i) => !p.archived && Number.isFinite(finish(state, plan, i)) && finish(state, plan, i) > p.due);
  const legend = { work: 'Project work', buffer: 'Buffer', protected: 'Private', reserved: 'Reserved', away: 'Away', free: 'Open', off: 'Not working' };
  // Work and buffer cells name the project and use its calendar colour.
  const label = k => { const [kind, p] = k.split(':'); return p == null ? legend[kind] : (kind === 'buffer' ? 'Buffer · ' : '') + (projects[p]?.name ?? 'Project'); };
  const slotCell = k => { const [kind, p] = k.split(':'); return '<span class="load-cell ' + kind + (p != null ? ' proj" style="' + color(Number(p)) : '') + '" title="' + esc(label(k)) + '">' + esc(label(k)) + '</span>'; };
  const cell = day => day.every(k => k === day[0]) ? slotCell(day[0]) : '<span class="load-split">' + day.map(slotCell).join('') + '</span>';
  const capacity = '<section class="panel" id="capacity"><div class="section-head"><div><h2>Team capacity</h2><p>One cell per person per workday, split into ' + slotH + 'h slots when they differ.</p></div>' + periodPicker() + '</div><div class="scroll"><table class="data load-table"><thead><tr><th>Team member</th>' + Array.from({ length: nd }, (_, i) => '<th' + (d0 + i === todayDay() ? ' class="today"' : '') + '>' + fmt((d0 + i) * spd, { weekday: 'short', day: 'numeric' }) + '</th>').join('') + '</tr></thead><tbody>' + loads.map((slots, r) => '<tr><td>' + esc(team[r][0].name) + '</td>' + Array.from({ length: nd }, (_, d) => '<td>' + cell(slots.slice(d * spd, d * spd + spd)) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div></section>';
  const requests = state.leaveRequests ?? [];
  const flat = loads.flat(), free = flat.filter(k => k === 'free').length, working = flat.filter(k => k !== 'away' && k !== 'off').length, openTasks = state.tasks.filter(t => t.actual == null).length;
  return schedulingDecisions() + datesBox(datesToAgree(state.tasks)) + (requests.length ? tableBox('Time-off requests', ['Who', 'Asks to', 'When', 'Reason', ''], requests.map(r => [esc(who(r.who).name), r.remove ? 'Remove time off' : r.from != null ? 'Move time off' : 'Take time off', leaveText(r), esc(r.reason || '—'), '<button data-review-request="' + r.id + '">Review</button>']), '', 'requests') : '') + metrics([['Open capacity', free * slotH + 'h', '', 'capacity', meter(free, working, 'of ' + working * slotH + 'h working time')], ['Tasks waiting now', waiting.length, waiting.length ? 'warn' : '', 'blockers', meter(waiting.length, openTasks, 'of ' + openTasks + ' open tasks')], ['Milestones at risk or late', late.length, late.length ? 'bad' : '', 'milestones', meter(late.length, active(projects).length, 'of ' + active(projects).length + ' projects')]]) + capacity + '<div class="pair">' + tableBox('Blockers to review', ['Task', 'Owner', 'Waiting for'], waiting.map(t => ['<button class="link" data-task="' + t.id + '">' + esc(t.name) + '</button><small class="meta-line">' + esc(projects[t.p].name) + '</small>', esc(who(t.wait.who).name), esc(t.wait.reason)]), 'No waiting tasks.', 'blockers') + (differs.length ? tableBox('Jira assignee differs from the plan', ['Task', 'Planned for', 'Jira assignee'], differs.map(([t, x]) => ['<button class="link" data-task="' + t.id + '">' + esc((t.key ? t.key + ' ' : '') + t.name) + '</button>', esc(who(x.who).name), esc(t.assignee.name)]), '') : '') + '</div>' + milestones() +
    tableBox('Recent changes', ['When', 'Who', 'What'], (state.changes ?? []).slice(0, 8).map(c => [new Date(c.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), esc(c.by), esc(c.what)]), 'No changes yet.', 'changes', undo ? '<button id="undoLast" title="' + esc(undo) + '">↶ Undo last change</button>' : '') + syncBox();
}
/** Timesheet entries this role sees in the period. */
function visibleEntries() {
  return logsInPeriod().filter(e => (role === 'member' ? e.who === member : role === 'pm' ? e.p === pmProject : true));
}
const exportButton = () => '<button data-export>Export CSV</button>';
/** Download the visible entries as CSV for invoicing or payroll. */
function exportCsv() {
  const rows = [['Date', 'Person', 'Project', 'Work', 'Hours', 'Comment'], ...visibleEntries().sort((a, b) => a.date.localeCompare(b.date)).map(e => {
    const t = state.tasks.find(t => t.id === e.task);
    return [e.date, people[e.who]?.name ?? '', isOff(e) ? 'Time off' : e.p != null ? projects[e.p]?.name ?? '' : 'Internal work', t ? t.name : isOff(e) ? e.absence || 'Time off' : e.label ?? '', (e.minutes / 60).toFixed(2), e.note ?? ''];
  })];
  downloadCsv(rows, 'timesheet-' + period.from + '_' + period.to + '.csv');
}
function downloadCsv(rows, name) {
  // A leading = + - @ would make spreadsheets run the cell as a formula.
  const cell = v => '"' + String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' })), download: name });
  a.click();
  URL.revokeObjectURL(a.href);
}
function timesheetView() {
  const entries = logsInPeriod().filter(e => e.who === member).sort((a, b) => a.date.localeCompare(b.date));
  const pending = timeOffToRecord(entries);
  const toRecord = pending.length ? tableBox('Time off to record', ['Date', 'Time off', 'Hours', ''], pending.map(x => [weekdayName(x.date), esc(x.reason || 'Time off'), hours(x.minutes), '<button data-record-off="' + esc(JSON.stringify(x)) + '">Record</button>']), '', 'toRecord', pending.length > 1 ? '<button class="primary" data-record-all>Record all</button>' : '') : '';
  return '<div class="report-bar">' + periodPicker() + exportButton() + '</div>' + cutNote() + timeStats(entries, 'Total recorded') + toRecord + tableBox('Time entries', ['Date', 'Work', 'Duration', timeInJira ? 'Comment' : 'Personal note', ''], entries.map(e => {
    const t = state.tasks.find(t => t.id === e.task);
    return [weekdayName(e.date), t ? esc(projects[t.p].name) + '<small class="meta-line">' + esc(t.name) + '</small>' : isOff(e) ? esc(offLabel(e)) : e.label ? esc(e.label) : 'Internal work', hours(e.minutes), esc(e.note || '—'), '<button data-entry="' + esc(e.id) + '">Edit</button>'];
  }), timeInJira ? 'No time logged in Jira in this period. Use Log time to add a work log.' : 'No time recorded in this period. Use Log time to add an entry.');
}
const periodLength = () => Math.round((Date.parse(period.to) - Date.parse(period.from)) / DAY) + 1;
/** The period split into days (up to two weeks) or weeks (longer): [label, first ISO date, last ISO date]. */
function periodBuckets(entries = []) {
  const days = periodLength();
  // Weekend days only get a column when time was logged on them.
  if (days <= 14) return Array.from({ length: days }, (_, i) => isoAdd(period.from, i)).filter(iso => weekday(iso) % 6 !== 0 || entries.some(e => e.date === iso)).map(iso => [weekdayName(iso), iso, iso]);
  const out = [];
  for (let from = period.from; from <= period.to;) {
    const to = [isoAdd(from, 6 - (weekday(from) + 6) % 7), period.to].sort()[0];
    out.push(['Week of ' + weekdayName(from).replace(/^\w+ /, ''), from, to]);
    from = isoAdd(to, 1);
  }
  return out;
}
const byDay = () => periodLength() <= 14;
// Kinds of recorded time, with the colour class the report charts use for each.
const KINDS = [['Project work', isProject, 'w'], ['Internal work', isInternal, 'p'], ['Time off', isOff, 'x']];
const kindKey = entries => '<div class="legend sub">' + KINDS.filter(([, f]) => entries.some(f)).map(([label, , css]) => '<span><i class="swatch ' + css + '"></i>' + label + '</span>').join('') + '</div>';
/** One bar of `entries` split by kind, as wide as their share of `max` minutes. */
function kindBar(entries, max) {
  const parts = KINDS.map(([label, f, css]) => [label, sumTime(entries.filter(f)), css]).filter(([, n]) => n > 0), text = parts.map(([label, n]) => hours(n) + ' ' + label.toLowerCase()).join(' · ');
  return parts.length ? '<div class="effort-bar split" role="img" aria-label="' + text + '">' + parts.map(([, n, css]) => '<span class="' + css + '" style="width:' + 100 * n / max + '%"></span>').join('') + '</div><small class="meta-line">' + text + '</small>' : '—';
}
/** Column chart: time per day or week of the period, stacked by kind of work. Every column carries its total as text. */
function timeChart(entries, title) {
  const cols = periodBuckets(entries).map(([label, from, to]) => { const mine = entries.filter(e => e.date >= from && e.date <= to); return { label, total: sumTime(mine), parts: KINDS.map(([, f, css]) => [sumTime(mine.filter(f)), css]).filter(([n]) => n > 0) }; });
  const max = Math.max(1, ...cols.map(c => c.total));
  return '<section class="panel"><div class="section-head"><h2>' + title + '</h2>' + kindKey(entries) + '</div><div class="content">' + (entries.length ? '<div class="cols">' + cols.map(c => '<div class="col"><i style="flex:' + (max - c.total) + '"></i><b>' + (c.total ? hours(c.total) : '') + '</b><div class="stack" style="flex:' + c.total + '">' + c.parts.map(([n, css]) => '<i class="' + css + '" style="flex:' + n + '"></i>').join('') + '</div><span>' + c.label + '</span></div>').join('') + '</div>' : '<p class="empty">No time recorded in this period.</p>') + '</div></section>';
}
function reportView() {
  const pm = role === 'pm', personal = role === 'member', entries = visibleEntries();
  const bar = '<div class="report-bar">' + periodPicker() + exportButton() + (pm ? '<label>Project <select id="pmProject">' + options(me.pmProjects.filter(i => projects[i]).map(i => [i, projects[i].name]), pmProject) + '</select></label>' : '') + '</div>' + cutNote();
  if (pm) {
    const bySystem = systems.map((system, i) => [system, sumTime(entries.filter(e => state.tasks.find(t => t.id === e.task)?.s === i))]).filter(([, n]) => n > 0).map(([system, n], _, all) => [esc(system), hoursBar(n, Math.max(...all.map(x => x[1])), pmProject)]);
    const p = projects[pmProject];
    if (!p) return bar + '<p class="empty">No projects are assigned to you yet.</p>';
    return bar + metrics([['Project hours', hours(sumTime(entries))], ['Milestone forecast', span(...forecast(pmProject))], ['Requested milestone', dueText(p)]]) + '<div class="pair">' + timeChart(entries, 'Project time by ' + (byDay() ? 'day' : 'week')) + tableBox('Time by system', ['System', 'Recorded time'], bySystem, 'No project hours recorded in this period.') + '</div><button data-page="outlook">Open project outlook →</button>';
  }
  const stats = timeStats(entries, 'Recorded hours');
  const groups = tableBox('Time by project', ['Project or category', 'Recorded time'], projectTotals(entries), 'No entries for this period.');
  const chart = timeChart(entries, 'Time by ' + (byDay() ? 'day' : 'week'));
  if (personal) return bar + stats + '<div class="pair">' + chart + groups + '</div>';
  const perPerson = active(people).map(([p, i]) => [p, entries.filter(e => e.who === i)]), most = Math.max(0, ...perPerson.map(([, mine]) => sumTime(mine)));
  return bar + stats + '<div class="pair">' + chart + groups + '</div>' + utilization(entries) + '<div class="pair">' + tableBox('Recorded time by member', ['Member', 'Recorded time', 'Total'], perPerson.map(([p, mine]) => [esc(p.name), kindBar(mine, most), '<b>' + hours(sumTime(mine)) + '</b>']), '', '', kindKey(entries)) + '<div>' + accuracy() + '</div></div>' + teamOverTime(entries);
}
/**
 * Booked and recorded share of each person's working time in the period. Time off and holidays are not working time.
 * Team total first and people in settings order: it is for balancing load, not for ranking people.
 */
function utilization(entries) {
  const [d0, d1] = periodDays(), n = Math.max(0, d1 - d0 + 1) * spd, start = d0 * spd;
  const endOfToday = M.now + (todayDay() >= 0 ? spd : 0) - start;
  const rows = active(people).map(([p, i]) => ({ name: esc(p.name), ...slotCounts(loadSlots(start, n, i), M.now - start, endOfToday), logged: sumTime(entries.filter(e => e.who === i && !isOff(e))) }));
  const team = rows.reduce((t, r) => ({ ...t, work: t.work + r.work, own: t.own + r.own, open: t.open + r.open, soFar: t.soFar + r.soFar, logged: t.logged + r.logged }), { name: '<b>Team</b>', work: 0, own: 0, open: 0, soFar: 0, logged: 0 });
  const booked = r => { const all = r.work + r.own + r.open, x = Math.round(100 * (r.work + r.own) / all); return all ? healthPill(health(x, all, target()), x + '% · ') : '—'; };
  const recorded = r => hours(r.logged) + (r.soFar ? ' · ' + Math.round(100 * r.logged / (r.soFar * slotH * 60)) + '%' : '');
  const split = r => { const all = r.work + r.own + r.open, text = hrs(r.work) + ' planned · ' + hrs(r.own) + ' private · ' + hrs(r.open) + ' open'; return all ? '<div class="effort-bar split" role="img" aria-label="' + text + '"><span class="w" style="width:' + 100 * r.work / all + '%"></span><span class="p" style="width:' + 100 * r.own / all + '%"></span></div><small class="meta-line">' + text + '</small>' : '—'; };
  const key = '<div class="legend sub"><span><i class="swatch w"></i>Planned work</span><span><i class="swatch p"></i>Private time</span><span><i class="swatch o"></i>Open</span></div>';
  return tableBox('Utilization', ['Member', 'Working time ahead', 'How it is booked', 'Booked from today', 'Recorded so far'], [team, ...rows].map(r => [r.name, hrs(r.work + r.own + r.open), split(r), booked(r), recorded(r)]), '', 'utilization', key) +
    '<details class="explain"><summary>How utilization is calculated</summary><p>Booked is planned work (with buffers) and private time as a share of working time from today to the end of the period: the plan does not keep finished work, so past days are left out. Time off and public holidays are not counted. Healthy is 50–' + target() + '%, which leaves room for interruptions and overruns; above ' + target() + '% the plan has little slack. Recorded so far compares logged hours with working time up to today.</p></details>';
}
const target = () => settings.general.targetUtilization ?? 85;
const HEALTH_KIND = { Underused: 'done', Healthy: 'on-track', Stretched: 'at-risk', Over: 'late', 'No capacity': 'waiting' };
const healthPill = (h, prefix = '') => pill(prefix + h, HEALTH_KIND[h]);
const h1 = x => (Math.round(x * 10) / 10).toLocaleString('en-GB') + 'h';
/** Capacity of the current plan, or of the open what-if so its effect on the months shows. */
const capacityNow = () => (scenario ? capacity(M, scenario.next, scenario.slots, today, horizon) : capacity(M, state, plan, today, horizon));

/** Team manager: per month, who has room, who is overloaded, and which monthly loads nobody covers. */
function capacityView() {
  const c = capacityNow(), sum = f => c.totals.reduce((n, t) => n + f(t), 0), net = sum(t => t.net), demand = sum(t => t.demand), gap = sum(t => t.gap);
  const stretched = c.rows.filter(r => r.months.some(m => m.health === 'Over' || m.health === 'Stretched')).length;
  if (capMonth >= c.months.length) capMonth = 0;
  const bar = '<div class="report-bar"><label>Horizon <select id="horizon">' + options([[3, '3 months'], [6, '6 months'], [12, '12 months']], horizon) + '</select></label>' + (scenario ? pill('Showing the what-if', 'at-risk') : '') + '<button data-export-capacity>Export CSV</button>' + (me.demo ? '' : '<button id="measureLoads">Measure monthly loads</button>') + '</div>';
  const kpis = metrics([['Available hours', h1(net)], ['Needed hours', h1(demand), demand > net ? 'bad' : '', 'cvd', meter(demand, net, Math.round(100 * demand / net) + '% of available')], ['Not covered', h1(gap), gap >= 0.05 ? 'bad' : '', 'loads', meter(gap, demand, Math.round(100 * gap / demand) + '% of needed')], ['People stretched or over', stretched, stretched ? 'warn' : '', 'heatmap', meter(stretched, c.rows.length, 'of ' + c.rows.length + ' people')]]);

  // Available against needed hours per month: paired bars on one scale, numbers beside them.
  const most = Math.max(1, ...c.totals.flatMap(t => [t.net, t.demand])), w = x => (100 * x / most).toFixed(1) + '%';
  const chart = '<section class="panel" id="cvd"><div class="section-head"><h2>Available and needed hours</h2><div class="legend"><span><i class="swatch cap"></i>Available</span><span><i class="swatch dem"></i>Needed</span></div></div><div class="content cvd">' +
    c.months.map((m, k) => { const t = c.totals[k], tip = m.label + ' · available ' + h1(t.net) + ' · needed ' + h1(t.demand); return '<div class="cvd-row" title="' + esc(tip) + '"><span>' + m.label + '</span><div class="cvd-bars" role="img" aria-label="' + esc(tip) + '"><i class="cap" style="width:' + w(t.net) + '"></i><i class="dem" style="width:' + w(t.demand) + '"></i></div><small>' + h1(t.net) + ' / ' + h1(t.demand) + (t.demand > t.net ? ' · <b class="late">' + h1(t.demand - t.net) + ' short</b>' : '') + '</small></div>'; }).join('') + '</div></section>';
  const tone = { bad: ['Act', 'late'], warn: ['Review', 'at-risk'], info: ['Note', 'done'] };
  const insights = '<section class="panel" id="insights"><div class="section-head"><h2>What needs attention</h2></div><div class="content">' + (c.insights.map(x => '<p class="insight">' + pill(...tone[x.tone]) + esc(x.text) + '</p>').join('') || '<p class="empty">Nothing: everyone is within ' + c.target + '% and every monthly load is covered.</p>') + '</div></section>';

  // Health is written in each cell, so it never rests on colour alone. A cell opens that month below.
  const heat = '<section class="panel" id="heatmap"><div class="section-head"><div><h2>Utilization by month</h2><p>Healthy is 50–' + c.target + '%. Select a month for details.</p></div></div><div class="scroll"><table class="data heat"><thead><tr><th>Member</th>' + c.months.map(m => '<th>' + m.label + '</th>').join('') + '</tr></thead><tbody>' +
    c.rows.map(r => '<tr><td>' + esc(r.name) + '</td>' + r.months.map((m, k) => '<td><button class="heat-cell h-' + m.health.toLowerCase().replace(/ /g, '-') + '" data-cap-month="' + k + '" title="' + esc(r.name + ' · ' + c.months[k].label + ' · ' + h1(m.total) + ' of ' + h1(m.net)) + '"><b>' + (m.net ? Math.round(m.pct) + '%' : '—') + '</b><small>' + m.health + '</small></button></td>').join('') + '</tr>').join('') + '</tbody></table></div></section>';

  const details = tableBox('Month details', ['Member', 'Available', 'Planned work', 'Other Jira work', 'Monthly loads', 'Overhead', 'Used'],
    c.rows.map(r => { const x = r.months[capMonth]; return [esc(r.name), h1(x.net) + (x.absence ? '<small class="meta-line">after ' + h1(x.absence) + ' off</small>' : ''), h1(x.planned + x.private), h1(x.other), h1(x.support), h1(x.overhead), healthPill(x.health, (x.net ? Math.round(x.pct) + '% · ' : ''))]; }),
    'No team members yet.', 'details', '<label class="sub">Month <select id="capMonth">' + options(c.months.map((m, k) => [k, m.label]), capMonth) + '</select></label>');

  const loads = tableBox('Monthly loads', ['Project', 'Per month', 'Covered by', 'Not covered'],
    c.loads.map(l => { const gp = l.months.reduce((n, m) => n + m.gap, 0); return [projectLink(l.p), h1(l.hours) + '<small class="meta-line">' + esc(l.source) + '</small>', [l.lead, l.back].filter(x => x != null).map(x => esc(who(x).name)).join(', then ') || '<span class="late">Nobody</span>', gp >= 0.05 ? '<b class="late">' + h1(gp) + '</b>' : '—']; }),
    'No monthly loads. For support work, set a project’s Monthly load in Delivery Hub Teams settings → Projects.', 'loads') +
    (c.loads.length ? '<p class="sub">The lead takes a load first, then the backup, each up to ' + c.target + '%. Loads do not move ticket dates.</p>' : '');

  const other = settings.general.loadProjects ? tableBox('Other Jira work', ['Member', 'Issue', 'Hours left', 'Due'],
    c.external.map(e => [esc(who(e.who).name), '<button class="link" data-issue="' + esc(e.key) + '">' + esc(e.key) + '</button> ' + esc(e.summary), h1(e.hours), e.provisional ? pill('No due date', 'waiting') : e.overdue ? pill('Overdue', 'late') : fmtIso(e.to)]),
    'No open issues in ' + esc(settings.general.loadProjects) + ' are assigned to the team.', 'other') : '';
  return bar + kpis + '<div class="pair">' + insights + chart + '</div>' + heat + details + loads + other;
}
const fmtIso = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
function exportCapacity() {
  const c = capacityNow(), r1 = x => (Math.round(x * 10) / 10).toFixed(1);
  downloadCsv([['Month', 'Member', 'Gross h', 'Absence h', 'Net h', 'Planned h', 'Private h', 'Other Jira h', 'Monthly loads h', 'Overhead h', 'Total h', 'Utilization %', 'Remaining h', 'Over h', 'Health'],
    ...c.months.flatMap((m, k) => c.rows.map(r => { const x = r.months[k]; return [m.key, r.name, r1(x.gross), r1(x.absence), r1(x.net), r1(x.planned), r1(x.private), r1(x.other), r1(x.support), r1(x.overhead), r1(x.total), x.net ? Math.round(x.pct) : '', r1(x.remaining), r1(x.over), x.health]; }))],
  'capacity-' + c.months[0].key + '_' + c.months.at(-1).key + '.csv');
}

/** Estimated against actual hours of tasks finished in Delivery Hub Teams (the history window), grouped by type, system or person. */
function accuracy() {
  const done = state.completed.filter(c => c.est > 0), name = { type: c => types[c.type]?.name, system: c => systems[c.s], person: c => people[c.who]?.name }[accuracyBy];
  const groups = new Map();
  for (const c of done) { const k = name(c) ?? '—', g = groups.get(k) ?? { n: 0, est: 0, act: 0 }; g.n++; g.est += c.est; g.act += c.hours; groups.set(k, g); }
  const most = Math.max(1, ...[...groups.values()].flatMap(g => [g.est, g.act]));
  const rows = [...groups].sort((a, b) => b[1].n - a[1].n).map(([k, g]) => {
    const diff = Math.round(100 * (g.act - g.est) / g.est), text = Math.round(g.est) + 'h estimated · ' + Math.round(g.act) + 'h actual';
    return [esc(k), g.n, '<div class="cvd-bars" role="img" aria-label="' + text + '"><i class="cap" style="width:' + 100 * g.est / most + '%"></i><i class="dem" style="width:' + 100 * g.act / most + '%"></i></div><small class="meta-line">' + text + '</small>', pill(Math.abs(diff) <= 10 ? 'On estimate' : diff > 0 ? diff + '% over' : -diff + '% under', diff > 10 ? 'late' : 'on-track')];
  });
  const tools = '<div class="row"><div class="legend sub"><span><i class="swatch cap"></i>Estimated</span><span><i class="swatch dem"></i>Actual</span></div><label class="sub">Group by <select id="accuracyBy">' + options([['type', 'Task type'], ['system', 'System'], ['person', 'Person']], accuracyBy) + '</select></label></div>';
  return tableBox('Estimate accuracy', [{ type: 'Task type', system: 'System', person: 'Person' }[accuracyBy], 'Finished tasks', 'Estimated and actual', 'Difference'], rows, 'No finished tasks to compare yet. Recording a finish compares the actual hours with the estimate.', 'accuracy', tools) + '<p class="sub">Tasks finished in Delivery Hub Teams in the last ' + settings.general.historyMonths + ' months. Within 10% counts as on estimate.</p>';
}
/** Team report: each person's hours per day or week of the period, with totals. */
function teamOverTime(entries) {
  const buckets = periodBuckets(entries), team = active(people);
  const sum = (list, [, from, to]) => sumTime(list.filter(e => e.date >= from && e.date <= to));
  const most = Math.max(1, ...team.flatMap(([, i]) => buckets.map(b => sum(entries.filter(e => e.who === i), b))));
  // The darker the cell, the more hours; the number stays in it.
  const rows = team.map(([p, i]) => { const mine = entries.filter(e => e.who === i); return [esc(p.name), ...buckets.map(b => (sum(mine, b) ? '<span class="load-cell" style="background:rgb(58 158 126/' + (0.12 + 0.4 * sum(mine, b) / most).toFixed(2) + ')">' + hours(sum(mine, b)) + '</span>' : '<span class="load-cell sub">—</span>')), '<b>' + hours(sumTime(mine)) + '</b>']; });
  rows.push(['<b>Team</b>', ...buckets.map(b => '<b>' + hours(sum(entries, b)) + '</b>'), '<b>' + hours(sumTime(entries)) + '</b>']);
  return tableBox('Time by member and ' + (byDay() ? 'day' : 'week'), ['Member', ...buckets.map(([label]) => label), 'Total'], rows, '');
}
function logForm(existing, taskId) {
  if (role !== 'member' || (existing && existing.who !== member)) return;
  const e = existing ? { ...existing, task: isOff(existing) ? 'absence:' + existing.absence : existing.task } : { task: taskId || '', date: inPeriod(today) ? today : period.from, minutes: 60, note: '' };
  const internal = settings.general.internalIssue, g = settings.general;
  const choices = [
    ...(!timeInJira ? [['', 'Internal work']] : internal ? [['', 'Internal work (' + internal + ')']] : []),
    ...(g.absenceToJira ? ['', ...LEAVE_REASONS].filter(r => !timeInJira || absenceIssue(g, r)).map(r => ['absence:' + r, 'Time off · ' + (r || 'no reason') + (timeInJira ? ' (' + absenceIssue(g, r) + ')' : '')]) : []),
    ...state.tasks.filter(t => (!timeInJira || t.key) && (t.actual == null || t.id === e.task)).map(t => [t.id, projects[t.p].name + ' / ' + (t.key ? t.key + ' ' : '') + t.name])
  ];
  if (!choices.length) return modal('Log time', '<p>Time is logged on Jira issues, and none are planned for you yet. Ask the team manager to refresh from Jira.</p><div class="actions"><button data-dismiss>Close</button></div>');
  taskAction(taskId, existing ? 'Edit time entry' : 'Log time', '<form id="logForm" data-id="' + esc(existing?.id || '') + '"><div class="formgrid">' + selectField('Work', 'entryTask', choices, e.task || '', true) + '<label class="field full">Date<input type="date" name="when" required value="' + esc(e.date) + '"></label><label class="field">Hours<input type="number" name="hours" min="0" max="24" step="1" value="' + Math.floor(e.minutes / 60) + '" required></label><label class="field">Minutes<input type="number" name="minutes" min="0" max="59" step="1" value="' + e.minutes % 60 + '" required></label><label class="field full">' + (timeInJira ? 'Comment (visible in Jira)' : 'Personal note (optional)') + '<textarea name="note" rows="2" maxlength="400">' + esc(e.note) + '</textarea></label></div><p role="alert" id="logError" class="late"></p><div class="actions">' + (existing ? '<button type="button" data-remove-log="' + esc(existing.id) + '">Delete entry</button>' : '') + '<button type="button" ' + cancelTaskAction(taskId) + '>Cancel</button><button class="primary">Save time</button></div></form>');
}
$('memberPreview').onchange = () => {
  member = Number($('memberPreview').value);
  try { sessionStorage.setItem('relay.preview.member', String(member)); } catch {}
  announce(''); $('body').replaceChildren(); render();
};
const logAttempts = new WeakMap();
document.addEventListener('submit', async event => {
  if (event.target.id !== 'logForm' || role !== 'member') return;
  event.preventDefault();
  if (busy) return;
  const form = event.target, error = $('logError'), submit = submitButton(form);
  const data = new FormData(form), minutes = Number(data.get('hours')) * 60 + Number(data.get('minutes')), dateValue = data.get('when');
  if (minutes <= 0) { error.textContent = 'Enter a positive duration.'; return; }
  const signature = JSON.stringify([...data]), prev = logAttempts.get(form);
  const id = signature === prev?.signature ? prev.id : crypto.randomUUID();
  logAttempts.set(form, { signature, id });
  const old = state.logs.find(x => x.id === form.dataset.id);
  const entry = { id: old?.id ?? (timeInJira ? undefined : id), issue: old?.issue, prevTask: old ? (isOff(old) ? 'absence:' + old.absence : old.task ?? '') : undefined, prevDate: old?.date, task: data.get('entryTask') || '', date: dateValue, minutes, note: data.get('note') };
  submit.disabled = true;
  error.textContent = '';
  const ok = await send({ kind: 'log', entry }, (timeInJira ? 'Logged in Jira · ' : 'Time saved · ') + hours(minutes) + ' on ' + weekdayName(dateValue) + '.', { error, opId: id });
  submit.disabled = false;
  if (ok) { if (!inPeriod(dateValue)) setPeriod(period.mode === 'custom' ? 'week' : period.mode, dateValue); load(); }
});
document.addEventListener('click', event => {
  const b = event.target.closest('button'); if (!b) return;
  if (b.dataset.page) { tab = b.dataset.page; render(); }
  if (['board', 'list'].includes(b.dataset.queueLayout)) {
    queueLayout = b.dataset.queueLayout;
    render();
    document.querySelector('[data-queue-layout="' + queueLayout + '"]').focus();
  }
  if (b.dataset.jump) {
    const target = document.getElementById(b.dataset.jump);
    target?.scrollIntoView();
    if (target?.tabIndex === -1 && target.hasAttribute('tabindex')) target.focus({ preventScroll: true });
  }
  if (b.hasAttribute('data-export')) exportCsv();
  if (b.hasAttribute('data-export-capacity')) exportCapacity();
  if (b.dataset.capMonth !== undefined) { capMonth = Number(b.dataset.capMonth); render(); document.getElementById('details')?.scrollIntoView(); }
  if (b.id === 'measureLoads') measureLoads();
  if (b.dataset.push) pushToJira(b.dataset.pushTask, b.dataset.push);
  if (b.dataset.confirmDate) answerDate(b.dataset.confirmDate, state.tasks.find(t => t.id === b.dataset.confirmDate)?.asked);
  if (b.dataset.proposeDate) proposeDate(b.dataset.proposeDate);
  if (role !== 'member') return;
  if (b.dataset.recordOff) recordTimeOff([JSON.parse(b.dataset.recordOff)]);
  if (b.hasAttribute('data-record-all')) recordTimeOff(timeOffToRecord(logsInPeriod().filter(e => e.who === member)));
  if (b.dataset.logTask) logForm(null, b.dataset.logTask);
  if (b.dataset.entry) logForm(state.logs.find(e => e.id === b.dataset.entry));
  if (b.dataset.removeLog) modal('Delete time entry?', '<p>This removes the recorded hours from your timesheet and the reports.</p><div class="actions"><button data-dismiss>Cancel</button><button class="primary" data-delete-log="' + esc(b.dataset.removeLog) + '">Delete entry</button></div>');
  if (b.dataset.deleteLog) { const old = state.logs.find(x => x.id === b.dataset.deleteLog); send({ kind: 'deleteLog', id: old?.id, issue: old?.issue, date: old?.date }, 'Time entry deleted.'); }
});

/** Days of the member's time off up to today, in the period, with no time-off entry yet: { date, minutes, reason }. */
function timeOffToRecord(entries) {
  if (!settings.general.absenceToJira) return [];
  const out = [], perDay = people[member]?.hoursPerDay ?? settings.general.workdayHours;
  for (const l of state.leave.filter(l => l.who === member)) {
    const days = new Map(); // workday → slots away that the person works
    for (let s = l.start; s < l.start + l.len; s++) if (!off(member, s)) days.set(Math.floor(s / spd), (days.get(Math.floor(s / spd)) ?? 0) + 1);
    for (const [d, n] of days) {
      const date = M.cal.isoOfDay(d);
      if (inPeriod(date) && date <= today && !entries.some(e => e.date === date && isOff(e))) out.push({ date, minutes: Math.min(n * slotH, perDay) * 60, reason: l.reason ?? '' });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
/** Log each day of time off as the member's own entry (a Jira work log on its time-off issue in live mode). */
async function recordTimeOff(list) {
  let done = 0;
  for (const x of list) {
    if (!(await send({ kind: 'log', entry: { id: timeInJira ? undefined : crypto.randomUUID(), task: 'absence:' + x.reason, date: x.date, minutes: x.minutes, note: '' } }, ''))) break;
    done++;
  }
  await load();
  if (done) announce('Recorded ' + done + ' day' + (done === 1 ? '' : 's') + ' of time off' + (timeInJira ? ' in Jira.' : '.'));
}

/** Members asking for time off: it counts only after the team manager approves. */
const requesting = () => role === 'member' && leaveMode(settings.general) === 'request';
/** A member's pending time-off requests, above their calendar. */
function myRequests() {
  const mine = role === 'member' ? (state.leaveRequests ?? []).filter(r => r.who === member) : [];
  return mine.length ? '<div class="requests">' + mine.map(r => '<div class="detail request-row"><div><b>' + (r.remove ? 'Remove time off' : r.from != null ? 'Move time off' : esc(r.reason || 'Time off')) + ' · ' + leaveText(r) + '</b><small>Request waiting for the team manager</small></div><button data-cancel-request="' + r.id + '">Cancel request</button></div>').join('') + '</div>' : '';
}
/** Team manager: what approving a time-off request would move, then approve or decline. */
function reviewRequest(id) {
  const r = state.leaveRequests.find(x => x.id === id);
  if (!r) return;
  let impact = 'Approving frees this time for planning.';
  if (!r.remove) {
    try { const n = M.makeDraft(state, plan, { kind: 'leave', who: r.who, start: r.start, len: r.len, reason: r.reason, from: r.from }).moved.length; impact = n + (n === 1 ? ' assignment moves' : ' assignments move') + ' if you approve.'; }
    catch (e) { impact = 'This request can no longer be approved: ' + e.message; }
  }
  modal('Time-off request', '<p class="note"><b>' + esc(who(r.who).name) + ' · ' + (r.remove ? 'Remove time off' : r.from != null ? 'Move time off' : esc(r.reason || 'Time off')) + '</b><br>' + leaveText(r) + (r.from != null && !r.remove ? '<br><small>Currently from ' + fmt(r.from) + '</small>' : '') + '</p><p>' + esc(impact) + '</p><div class="actions"><button data-dismiss>Later</button><button data-decline-request="' + r.id + '">Decline</button><button class="primary" data-approve-request="' + r.id + '">Approve</button></div>');
}
async function measureLoads() {
  if (busy) return;
  busy = true; announce('Reading logged hours from Jira…');
  try { useWorkspace(await call('measureLoads', { range: periodRange() })); render(); announce('Monthly loads measured from the hours logged in the last 3 months.'); }
  catch (e) { announce(''); modal('Monthly loads were not measured', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
  finally { busy = false; }
}
async function runUndo() {
  if (busy) return;
  busy = true;
  try { useWorkspace(await call('undo', { demo: demoCtx(), range: periodRange() })); $('modal').close(); render(); announce('Change undone.'); }
  catch (e) { if (e.code === 'stale') await load(); modal('Nothing was undone', '<p>' + esc(e.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
  finally { busy = false; }
}
// Drag and drop. Team calendar: dropping a task on a day in someone's row previews a fixed start there.
// Work queue: onto another task in the table or in the task's own box changes its priority; into another box changes its state.
let dragging = null;
document.addEventListener('dragstart', e => {
  const id = e.target.closest?.('[data-drag]')?.dataset.drag;
  if (id) { dragging = id; e.dataTransfer.setData('text/plain', id); e.dataTransfer.effectAllowed = 'move'; }
});
const clearDrop = () => document.querySelectorAll('.drop-here, .drop-after').forEach(x => x.classList.remove('drop-here', 'drop-after'));
/** A task dropped on the lower half of another goes after it, else before it. */
const below = (el, e) => { const r = el.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; };
const rankTo = (id, to, after = false) => {
  try { preview({ kind: 'rank', taskId: id, to, after }); }
  catch (err) { modal('Priority not changed', '<p>' + esc(err.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
};
/** Where the dragged task would land in the work queue: { t, el, after } to change priority, { t, el, lane } to change state, or null. */
function queueDrop(e) {
  const t = state.tasks.find(x => x.id === dragging && canMove(x)), el = e.target.closest?.('[data-row]'), box = e.target.closest?.('[data-lane]');
  if (!t || (!el && !box)) return null;
  // Within its own box a drop changes the priority: the team manager's call only.
  if (el && (!box || box.dataset.lane === laneOf(t))) return el.dataset.row === t.id || !canRank(t) ? null : { t, el, after: below(el, e) };
  return box.dataset.lane === laneOf(t) ? null : { t, el: box, lane: box.dataset.lane };
}

const moveButton = (lane, label, primary = false) => '<button data-move-to="' + lane + '"' + (primary ? ' class="primary"' : '') + '>' + label + '</button>';
function showBoardMove(panel, title, body, buttons = '', primaryPreview = false) {
  taskPanel = panel;
  panel.editing = false;
  const t = state.tasks.find(t => t.id === panel.id);
  showPanel(t.name, '<p class="sub">' + esc(projects[t.p].name + (t.key ? ' · ' + t.key : '')) + '</p><h3 id="boardMoveTitle" tabindex="-1">' + title + '</h3>' + body);
  $('dialogFooter').innerHTML = (primaryPreview ? '<p class="late" id="taskImpactError" role="alert"></p>' : '') +
    '<div class="actions"><button data-dismiss>Cancel</button>' + buttons + '</div>';
  $('boardMoveTitle').focus();
}

function openBoardMove(t, lane, opener) {
  const panel = { id: t.id, board: true, destination: lane, opener };
  const from = laneOf(t);
  const waiting = moveButton('waiting', 'Move to Waiting');
  const finish = moveButton('done', 'Record finish');
  const resume = moveButton('ready', 'Return to queue', true);
  const options = { upcoming: waiting + moveButton('running', 'Check if it can start', true), ready: waiting + moveButton('running', 'Start task', true),
    running: waiting + finish, waiting: moveButton('waiting', 'Edit blocker') + resume };
  draft = null;
  formValues = null;
  if (!lane) return showBoardMove(panel, 'Move task', '<p>Currently in <b>' + queueLabels[from] + '</b>.</p>' +
    (from === 'upcoming' ? '<p class="note">' + esc(startBlocker(t)) + '</p>' : ''), options[from]);
  if (lane === 'waiting') return changeForm({ kind: 'pause', taskId: t.id }, panel);
  if (lane === 'done' && from === 'running') return changeForm({ kind: 'finish', taskId: t.id }, panel);
  if (lane === 'done') return showBoardMove(panel, 'Before you finish', '<p class="note">' +
    (from === 'waiting' ? 'Return this task to the queue and start it before recording a finish.' : 'Start this task, then use Finish on its card to record the hours you worked.') +
    '</p>', from === 'waiting' ? resume : moveButton('running', from === 'ready' ? 'Start task' : 'Check if it can start', true));
  if (lane === 'timing' && role === 'team') return changeForm({ kind: 'timing', taskId: t.id }, panel);
  if (from === 'waiting') return changeForm({ kind: 'resume', taskId: t.id }, panel);
  if (from === 'ready' && lane === 'running') {
    const op = { kind: 'start', taskId: t.id };
    let booked;
    try { booked = M.applyOp(state, op, me).slots.get(t.id); }
    catch (err) { return showBoardMove(panel, 'Review start', '<p class="note">' + esc(err.message) + '</p>'); }
    panel.baseRev = state.rev;
    const parallel = state.tasks.some(a => a.started && a.actual == null && a.started.who === booked.who);
    return showBoardMove(panel, 'Start task', '<p class="note"><b>Moves to In progress</b><br>' + esc(who(booked.who).name + ' · Calendar time ' + span(booked.start, booked.end - 1)) + '</p>' +
      (parallel ? '<p>Other work can stay in progress, with separate times on the calendar.</p>' : ''),
      '<button class="primary" data-confirm-start>Start task</button>', true);
  }
  if (from === 'upcoming' && (lane === 'ready' || lane === 'running')) {
    const constraint = M.startConstraint(state, plan, t);
    const other = constraint.task, canOpen = other && (role === 'team' || plan.get(other.id).who === member);
    const buttons = canOpen ? '<button data-task="' + esc(other.id) + '">Open prerequisite</button>' :
      constraint.kind === 'fixed' && role === 'team' ? moveButton('timing', 'Edit fixed start', true) : '';
    return showBoardMove(panel, 'Before you can start', '<p class="note">' + esc(constraint.text) + '</p>', buttons);
  }
  const hint = lane === 'upcoming' ? 'The planner uses Upcoming for work that still has something ahead of it. To put a task on hold, move it to Waiting.' :
    'This task has already started. You can mark it Waiting if it’s blocked, or record its finish when the work is done.';
  showBoardMove(panel, 'Choose how to move this task', '<p>' + hint + '</p>', options[from]);
}
document.addEventListener('dragover', e => {
  const d = queueDrop(e);
  if (d) {
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    clearDrop(); d.el.classList.add(d.after ? 'drop-after' : 'drop-here');
    return;
  }
  const lane = role === 'team' && e.target.closest?.('.lane[data-who]');
  if (!lane) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  if (!lane.classList.contains('drop-here')) { clearDrop(); lane.classList.add('drop-here'); }
});
document.addEventListener('dragend', () => { dragging = null; clearDrop(); });
document.addEventListener('drop', e => {
  const lane = e.target.closest?.('.lane[data-who]'), id = e.dataTransfer.getData('text/plain'), d = queueDrop(e);
  clearDrop();
  if (d) {
    e.preventDefault();
    if (!d.lane) return rankTo(d.t.id, d.el.dataset.row, d.after);
    const card = [...$('view').querySelectorAll('[data-move-task]')].find(button => button.dataset.moveTask === d.t.id);
    return openBoardMove(d.t, d.lane, card);
  }
  if (role !== 'team' || !lane || !state.tasks.some(t => t.id === id)) return;
  e.preventDefault();
  const r = lane.getBoundingClientRect(), slot = Number(lane.dataset.start) + Math.floor((e.clientX - r.left) / r.width * Number(lane.dataset.cols)), day = Math.floor(slot / spd);
  if (day * spd + spd <= M.now) return announce('Drop the task on today or a later day.');
  try { preview({ kind: 'timing', taskId: id, stamp: M.cal.isoOfDay(day), prefer: lane.dataset.who }); }
  catch (err) { modal('Task not moved', '<p>' + esc(err.message) + '</p><div class="actions"><button data-dismiss>Close</button></div>'); }
});
// Keyboard alternative to dragging in the work queue: Alt+Up / Alt+Down on a task moves it one place.
document.addEventListener('keydown', e => {
  const row = role === 'team' && e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.closest?.('tr[data-drag]');
  if (!row) return;
  const rows = [...document.querySelectorAll('tr[data-row]')], i = rows.indexOf(row), to = rows[e.key === 'ArrowUp' ? i - 1 : i + 1];
  e.preventDefault();
  if (to) rankTo(row.dataset.drag, to.dataset.row, e.key === 'ArrowDown');
});

load();

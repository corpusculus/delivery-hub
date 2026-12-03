// Planner page: holds the plan, runs every edit as a command, recalculates with the engine and redraws.
import { call, openIssue, openPage, isLocal, plannerLocation, sharePlanRoute } from '../common/backend.js';
import { $, esc, options, dialog, toast, download, pickFile, fmtDate, markTab, isoOf } from '../common/ui.js';
import { schedule, tree, LINK_TYPES } from '../../src/scheduler/schedule.js';
import { history, apply, CONSTRAINTS } from '../../src/scheduler/commands.js';
import { absenceMap, availability, publishedLoad } from '../../src/scheduler/resources.js';
import { effortPatch, TASK_TYPES, ROLES } from '../../src/scheduler/effort.js';
import { taskCosts } from '../../src/scheduler/cost.js';
import { compile } from '../../src/scheduler/formula.js';
import { occurrences, recurringCommand } from '../../src/scheduler/recurrence.js';
import { VIEWS as PLAN_VIEWS, evmMetrics } from './views.js';
import { changes, changeCount } from '../../src/jira-map.js';
import { bulkCommand } from '../../src/bulk.js';
import { parseMspdi, toMspdi } from '../../src/io/mspdi.js';
import { parseCsv, toCsv, tableOf, parseTable, parseRecords } from '../../src/io/csv.js';
import { toXlsx, readXlsx } from '../../src/io/xlsx.js';
import { importCommand, updateCommand, backupOf, restoreCommand, mapPeople, autoMap, reviewedUpdate, suggestedIssueKeys } from '../../src/io/outline.js';
import { demoOutline } from '../../src/demo.js';
import { payloadFromTable, checkHours, mergeHours, workItemBatches, MAX_RECORDS } from '../../src/ingest.js';
import { createChart, COLUMNS, GROUPS, parsePredecessors, formatDays, linkText } from './gantt.js';
import { parseDuration, isoAdd } from '../../src/scheduler/calendar.js';
import { saveAll, rebaseEdits, CHUNK } from '../../src/save.js';
import { progressCommand } from '../../src/scheduler/progress.js';
import { newDecisions } from '../common/bookings.js';
import { proposalsIn, previewTeamDate, dateImpact } from '../../src/plan-review.js';

const VIEWS = { ...PLAN_VIEWS, dates: drawTeamDates };
const today = () => isoOf(new Date());
const S = { notes: new Map(), rev: 0, settings: null, loaded: null, hist: null, result: null, pending: null, baselines: [], baseline: null, baselineId: '', view: null, canAdmin: false, drawer: null, saving: false,
  raid: [], resources: [], people: [], importPeople: {}, roles: {}, bookings: [], elsewhere: [], scenarios: [], sharedViews: [], absences: new Map(), actuals: null, scenario: null, liveHist: null, tab: 'gantt', ui: {} };
const plan = () => S.hist.plan;
const per = () => plan().calendar.dayMinutes;
const task = id => plan().tasks.find(t => t.id === id);
const label = id => { const t = task(id); return t?.key || t?.name || id; };
const stagedDates = new Map();
let latestDates = new Map();
const planWithTeamDates = () => {
  const current = plan();
  return latestDates.size ? { ...current, tasks: current.tasks.map(t => latestDates.has(t.id)
    ? { ...t, jira: { ...t.jira, teamDate: latestDates.get(t.id) } } : t) } : current;
};
const route = plannerLocation();
const remember = () => {
  if (!S.projectKey) return;
  try { localStorage.setItem('delivery-hub:projects:' + S.projectKey, JSON.stringify({ tab: S.tab, search: $('filterText').value, quick: $('quick').value })); } catch { /* storage can be disabled */ }
};
const chart = createChart($('gantt'), {
  command: run,
  error: msg => toast(msg, 'error'),
  select: id => { removeLabel(); if (S.drawer) { S.drawer = id; drawDrawer(); } },
  details: id => openDrawer(id),
  addNext: () => addTask(false),
  editLink,
  setPredecessors,
  /** A row dragged in the grid: under `parent` (null = top), between the neighbours it was dropped between. */
  move: (id, parent, beforeId, afterId) => {
    if (S.view.groupBy) return toast('Turn grouping off to reorder the plan.', 'error');
    run({ kind: 'move', id, parent, order: between(task(beforeId)?.order, task(afterId)?.order) });
  }
});

// ---------------------------------------------------------------- load / refresh

async function load(given) {
  const [res, loc] = await Promise.all([given ?? call('getPlan'), route]);
  latestDates = new Map();
  Object.assign(S, { rev: res.rev, settings: res.settings, loaded: res.plan, hist: history(res.plan), baselines: res.baselines, canAdmin: res.canAdmin, baseline: null, baselineId: '',
    notes: new Map(), raid: res.raid, resources: res.resources, people: res.people ?? [], importPeople: res.importPeople ?? {}, roles: res.roles, scenarios: res.scenarios, sharedViews: res.sharedViews, absences: absenceMap(res.resources), actuals: null, scenario: null, liveHist: null });
  S.projectKey = res.projectKey ?? res.plan.tasks.find(t => t.key && !t.external)?.key.split('-')[0];
  S.teamDateAvailable = res.teamDateAvailable;
  if (!given) sharePlanRoute(S.projectKey).catch(e => console.warn('Project plan link', e.message));
  S.view = { columns: COLUMNS.filter(c => c.on).map(c => c.name), zoom: 'week', groupBy: '', formulas: [], saved: [], ...res.view };
  Promise.all([reloadOrg(), call('getLoadElsewhere').then(r => (S.elsewhere = r.loads))]).then(refresh, () => {});
  publishLoad();
  drawViewMenus();
  $('zoom').value = S.view.zoom;
  chart.setZoom(S.view.zoom);
  $('settingsLink').hidden = !isLocal;
  const notes = [];
  if (!res.settings.startField) notes.push('No Start date field was found in Jira, so only Due dates are written. A project admin can choose the field in the planner settings.');
  if (res.truncated) notes.push('This plan shows the first 5,000 issues only. Narrow the scope in the planner settings.');
  setNotice(notes.join(' '));
  drawBaselines();
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('delivery-hub:projects:' + S.projectKey)) ?? {}; } catch { /* use defaults */ }
  const query = new URLSearchParams(loc.search), target = !given && (query.get('task') ?? query.get('issue'));
  if (!given) {
    $('filterText').value = saved.search ?? '';
    $('quick').value = saved.quick ?? '';
  }
  const requestedTab = query.get('tab') ?? (loc.hash.slice(1) || saved.tab);
  setTab(target ? 'gantt' : requestedTab, false);
  if (S.tab !== 'gantt') refresh();
  if (target) {
    const match = plan().tasks.find(t => t.id === target || t.key === target);
    if (match) focusTask(match.id);
    else toast('This issue is outside this project plan. It may be outside its Jira filter.');
  }
}

function refresh() {
  S.result = schedule(plan(), { today: today(), absences: S.absences });
  S.pending = S.scenario ? { create: [], update: [], linkAdd: [], linkRemove: [] } : changes(S.loaded, plan(), S.result, { accountOf });
  const n = S.scenario ? S.hist.log.length : changeCount(S.pending), cols = [...S.view.columns, ...(S.baseline && !S.view.columns.includes('bvar') ? ['bvar'] : []), ...S.view.formulas.map(f => 'f:' + f.name)];
  const costs = S.roles.seeCosts && cols.includes('cost') ? taskCosts(plan(), S.result, S.resources) : null;
  const formulas = S.view.formulas.map(f => { try { return { name: f.name, fn: compile(f.expr) }; } catch { return { name: f.name, fn: { evaluate: () => '#ERR' } }; } });
  chart.render({ plan: plan(), result: S.result, baseline: S.baseline, critical: $('critical').checked, visible: visibleSet(), columns: cols,
    extra: { resName, cost: id => costs?.get(id)?.total ?? 0, formulas, formulaRow, groupBy: S.view.groupBy } });
  $('save').textContent = S.scenario ? 'Save scenario' : needsApproval() ? 'Submit for approval' : 'Save to Jira';
  const count = proposalsIn(planWithTeamDates()).length;
  $('datesTab').hidden = !S.teamDateAvailable && !count;
  $('datesTab').textContent = count ? 'Team dates · ' + count : 'Team dates';
  updateApprovalTab();
  $('save').toggleAttribute('data-count', n > 0);
  if (n) $('save').dataset.count = n;
  $('save').disabled = S.saving;
  $('undo').disabled = !S.hist.canUndo || S.saving;
  $('redo').disabled = !S.hist.canRedo || S.saving;
  $('viewMenu').classList.toggle('on', !!(S.view.groupBy || S.baselineId)); // the menu hides these, so it shows that one is on
  removeLabel();
  drawStatus();
  if (S.drawer) drawDrawer();
  if (S.tab !== 'gantt') drawTab();
  if ($('scFinish')) $('scFinish').textContent = fmtDate(S.result.finishDate);
}

function updateApprovalTab() {
  const waiting = S.canAdmin ? S.scenarios.filter(s => s.status === 'submitted').length : 0;
  const button = $('tabs').querySelector('[data-tab="history"]');
  button.textContent = 'History & approvals' + (waiting ? ' · ' + waiting + ' waiting' : '');
  return waiting;
}

/** Everyone a task can get: the resource directory, then the project's Jira people who are not in it. */
const allPeople = () => [...S.resources, ...S.people.filter(p => !S.resources.some(r => r.id === p.accountId || r.accountId === p.accountId)).map(p => ({ id: p.accountId, accountId: p.accountId, name: p.name }))];
const resName = id => S.resources.find(r => r.id === id)?.name ?? S.people.find(p => p.accountId === id)?.name ?? (String(id ?? '').startsWith('file:') ? id.slice(5) + ' (not matched)' : id ?? '');
/** The Jira account a resource stands for (assignee): none for placeholders from a file and for generic resources. */
function accountOf(id) {
  const r = S.resources.find(x => x.id === id);
  if (r) return r.generic ? null : r.accountId ?? null;
  return S.people.some(p => p.accountId === id) ? id : null;
}
const needsApproval = () => S.settings?.requireApproval && !S.canAdmin;
/** What a formula column can read about a task. */
function formulaRow(t, r) {
  const d = m => (m == null ? null : Math.round(m / per() * 100) / 100);
  return { name: t.name, key: t.key ?? '', status: t.status ?? '', assignee: t.assignee ?? '', priority: t.priority ?? 500, progress: t.done ? 100 : t.progress ?? 0, milestone: !!t.milestone,
    duration: r ? d(r.finish - r.start) : null, start: r?.startDate ?? null, finish: r?.finishDate ?? null, slack: r ? d(r.ts) : null, critical: !!r?.critical, deadline: t.deadline ?? null,
    estimate: t.estimate ? t.estimate / 60 : 0, spent: t.spent ? t.spent / 60 : 0, work: t.work ? t.work / 60 : 0, budget: t.budget ?? null, done: !!t.done };
}

// ---------------------------------------------------------------- tabs

function setTab(name, persist = true) {
  if (!Object.hasOwn(VIEWS, name) || (name === 'dates' && !S.teamDateAvailable)) name = 'gantt';
  S.tab = name;
  markTab($('tabs'), name);
  document.body.dataset.tab = name; // the Gantt's tool row shows on its tab only
  enter($('view'));
  $('gantt').hidden = name !== 'gantt'; $('view').hidden = name === 'gantt';
  if (name === 'gantt') refresh(); else drawTab();
  if (persist) remember();
}

function focusTask(id) {
  const current = task(id);
  if (!current) return toast('This issue is outside the plan.', 'error');
  if (!visibleSet().has(id)) {
    $('filterText').value = '';
    $('quick').value = current.excluded ? 'excluded' : '';
    $('person').value = '';
  }
  if (S.result.byId.get(id)?.summary && S.view.groupBy) {
    S.view.groupBy = '';
    $('groupBy').value = '';
  }
  setTab('gantt');
  chart.select(id);
  openDrawer(id);
  $('drawerClose')?.focus();
}
/** Plays the entrance animation for what is drawn next (a tab change), not for the redraws after each edit. */
function enter(el) { el.classList.add('enter'); clearTimeout(el.enterTimer); el.enterTimer = setTimeout(() => el.classList.remove('enter'), 900); }
let tabTimer;
function drawTab() {
  clearTimeout(tabTimer); // edits in a burst redraw once
  const tab = S.tab;
  tabTimer = setTimeout(async () => {
    try {
      if (tab === 'reports') S.ui.evm = await evmMetrics(app);
      if (S.tab === tab) await VIEWS[tab]($('view'), app);
    } catch (e) {
      if (S.tab === tab) $('view').innerHTML = '<div class="section notice error">' + esc(e.message) + '</div>';
    }
  }, 0);
}
$('tabs').onclick = e => {
  const b = e.target.closest('button[data-tab]');
  if (!b || !S.hist) return;
  if (b.dataset.tab === 'history' && updateApprovalTab()) S.ui.approvalsOnly = true;
  setTab(b.dataset.tab);
};

/** Tell other plans what this plan's people are planned for, as Jira holds it now (after opening or saving). */
function publishLoad() {
  call('publishLoad', { rev: S.rev, key: app.projectKey(), runs: publishedLoad(S.loaded, schedule(S.loaded, { absences: S.absences }), today()) }).catch(e => console.warn('publishLoad', e.message));
}
/** Capacity left by other plans and bookings (availability()); recomputed when they or the calendar change. */
let avail = null;
function capacityOpts() {
  const k = [S.settings, S.elsewhere, S.bookings];
  if (!avail || avail.k.some((x, i) => x !== k[i])) avail = { k, v: availability(S.result.cal, { loads: S.elsewhere, bookings: S.bookings, own: app.projectKey() }) };
  return avail.v;
}
async function reloadOrg() {
  const o = await call('getOrg');
  Object.assign(S, { bookings: o.bookings, roles: o.roles, me: o.me });
  // Resource managers see how many booking requests wait for them, on the way to the portfolio where all of them are.
  const waiting = S.roles.manageResources ? S.bookings.filter(b => b.status === 'requested').length : 0;
  $('portfolioLink').textContent = 'Portfolio' + (waiting ? ' · ' + waiting + ' to decide' : '');
  const news = newDecisions(S.bookings, S.me, resName);
  if (news) toast(news);
}
/** Write values Jira already holds (e.g. a gate decision) into both the loaded and the edited plan, outside undo. */
function patchLocal(id, patch) {
  const fix = p => ({ ...p, tasks: p.tasks.map(t => (t.id === id ? { ...t, ...patch, saved: t.saved ? { ...t.saved, ...patch } : t.saved } : t)) });
  S.loaded = fix(S.loaded);
  const log = S.hist.log;
  S.hist.reset(fix(S.hist.plan));
  // Keep pending edits: replay them on the patched plan.
  for (const c of log) try { S.hist.run(c); } catch { /* an edit that no longer applies is dropped */ }
  refresh();
}
const app = {
  S, ui: S.ui, plan, result: () => S.result, run, refresh, call, task, label, per, today, openIssue, patchLocal, reloadOrg,
  resources: () => S.resources, resName, roles: () => S.roles, bookings: () => S.bookings, capacityOpts, absences: () => S.absences, raid: () => S.raid,
  settings: () => S.settings, canAdmin: () => S.canAdmin, baseline: () => S.baseline, baselines: () => S.baselines, scenarios: () => S.scenarios,
  setScenarios: v => { S.scenarios = v; updateApprovalTab(); }, setBaselines: v => { S.baselines = v; drawBaselines(); }, selected: () => chart.selected(), fileBase: () => fileBase(),
  projectKey: () => S.projectKey ?? 'Project',
  actuals: async () => (S.actuals ??= await allActuals()),
  reloadRaid: async () => { S.raid = (await call('getRaid')).raid; },
  goTo: id => { setTab('gantt'); chart.select(id); },
  newScenario: () => newScenario(), openScenario: id => openScenario(id)
};

function removeLabel() {
  const sel = chart.selected(), t = sel && task(sel);
  $('remove').textContent = t?.excluded ? 'Include' : String(sel ?? '').startsWith('new:') ? 'Remove' : 'Exclude';
  for (const b of $('rowTools').children) b.disabled = !t; // these act on the selected task
}

/** Run one command; a refused edit is explained and the chart snaps back. */
/** Apply an edit; false when it was refused (the plan is unchanged). */
function run(cmd) {
  let ok = true;
  try { S.hist.run(cmd); } catch (e) { toast(e.message, 'error'); ok = false; }
  refresh();
  return ok;
}

function drawStatus(progress) {
  const r = S.result, tasks = plan().tasks.filter(t => !t.excluded), warn = [...r.byId.values()].filter(x => x.warnings.length).length + r.warnings.length;
  const n = changeCount(S.pending);
  $('status').innerHTML = [
    '<span><b>' + tasks.length + '</b> tasks</span>',
    '<span>Start <b>' + fmtDate(plan().projectStart) + '</b></span>',
    '<span>Finish <b>' + fmtDate(r.finishDate) + '</b></span>',
    '<span><b>' + [...r.byId.values()].filter(x => x.critical && !x.summary).length + '</b> critical</span>',
    warn ? '<button type="button" class="status-link" data-show-warnings><b>' + warn + '</b> with warnings</button>' : '',
    '<span>' + (progress ?? (S.scenario ? 'Scenario: <b>' + S.hist.log.length + '</b> edits, kept out of Jira' : n ? '<b>' + n + '</b> unsaved change' + (n === 1 ? '' : 's') + ' (Jira not updated yet)' : 'All changes are in Jira')) + '</span>',
    '<span class="keys" aria-label="Bar colors"><span><i style="background:#d5e2ee;border-color:#8aa7c2"></i>planned</span><span><i style="background:#94afc9;border-color:#8aa7c2"></i>progress</span><span><i style="background:#dcefe6;border-color:#3a9e7e"></i>done</span><span><i style="border-color:#b5553c;box-shadow:inset 0 -3px 0 #b5553c"></i>critical</span></span>'
  ].join('');
}
$('status').addEventListener('click', e => {
  if (!e.target.closest('[data-show-warnings]')) return;
  $('filterText').value = '';
  $('person').value = '';
  $('quick').value = 'warn';
  setTab('gantt');
  if (S.result.warnings.length) setNotice(S.result.warnings.join(' '));
  $('quick').focus();
});

function setNotice(text, kind = '') {
  $('notice').hidden = !text;
  $('notice').textContent = text;
  $('notice').className = 'notice ' + kind;
}

// ---------------------------------------------------------------- filter

function visibleSet() {
  const text = $('filterText').value.trim().toLowerCase(), quick = $('quick').value, who = $('person').value, r = S.result, p = plan();
  const now = today(), soon = isoAdd(now, 14);
  if (quick === 'excluded') return new Set(p.tasks.filter(t => t.excluded).map(t => t.id));
  const match = t => {
    const row = r.byId.get(t.id);
    if (!row) return false;
    if (text && ![t.name, t.key, t.assignee, t.status].some(v => String(v ?? '').toLowerCase().includes(text))) return false;
    if (who && !peopleOf(t).includes(who)) return false;
    if (quick === 'soon') return !t.done && !row.summary && ((row.startDate >= now && row.startDate <= soon) || (row.finishDate >= now && row.finishDate <= soon) || (row.startDate < now && row.finishDate > soon));
    if (quick === 'critical') return row.critical && !row.summary;
    if (quick === 'warn') return row.warnings.length > 0;
    if (quick === 'late') return row.warnings.some(w => /^Overdue|after its deadline/.test(w));
    if (quick === 'milestone') return !!t.milestone;
    if (quick === 'open') return !t.done && !row.summary;
    return true;
  };
  const shown = new Set(), byId = new Map(p.tasks.map(t => [t.id, t]));
  for (const t of p.tasks) if (!t.excluded && match(t)) for (let x = t; x && !shown.has(x.id); x = byId.get(x.parent)) shown.add(x.id);
  return shown;
}
$('filterText').addEventListener('input', () => { chart.filter(visibleSet()); remember(); });
$('quick').addEventListener('change', () => { chart.filter(visibleSet()); remember(); });
$('updateProgress').onclick = () => updateProgress().catch(e => toast(e.message, 'error'));
$('person').addEventListener('change', () => chart.filter(visibleSet()));
// The list follows the plan's assignments, so it is filled when opened.
$('person').addEventListener('focus', () => {
  const names = [...new Set(plan().tasks.filter(t => !t.excluded).flatMap(peopleOf))].sort((a, b) => a.localeCompare(b));
  $('person').innerHTML = options([['', 'Everyone'], ...names.map(n => [n, n])], $('person').value);
});
/** Who works on a task: its Jira assignee and the resources assigned in the plan. */
function peopleOf(t) { return [t.assignee, ...(t.assignments ?? []).map(a => resName(a.resource))].filter(Boolean); }

// ---------------------------------------------------------------- structure editing

const siblings = parent => (tree(plan().tasks.filter(t => !t.excluded)).get(parent ?? null) ?? []);
// shortcut: orders are halved between neighbours; after ~50 moves into the same gap they lose precision — renumber siblings then.
const between = (a, b) => (a == null && b == null ? 0 : a == null ? b - 1 : b == null ? a + 1 : (a + b) / 2);
let newCount = 0;

function addTask(milestone) {
  const sel = task(chart.selected()), parent = sel ? sel.parent ?? null : null, sibs = siblings(parent);
  const i = sel ? sibs.findIndex(t => t.id === sel.id) : sibs.length - 1;
  const id = 'new:' + Date.now().toString(36) + (newCount++);
  // Without links a new task would start at the project start, possibly in the past; it starts today at the earliest.
  const snet = today() > plan().projectStart ? today() : undefined;
  run({ kind: 'add', task: { id, name: milestone ? 'New milestone' : 'New task', parent, order: between(sibs[i]?.order, sibs[i + 1]?.order), duration: milestone ? 0 : per(), milestone, snet } });
  chart.select(id);
  chart.editName(id);
}
function indent() {
  const sel = task(chart.selected());
  if (!sel) return toast('Select a task first.');
  const sibs = siblings(sel.parent), prev = sibs[sibs.findIndex(t => t.id === sel.id) - 1];
  if (!prev) return toast('There is no task above to indent under.');
  run({ kind: 'move', id: sel.id, parent: prev.id, order: between(siblings(prev.id).at(-1)?.order, undefined) });
}
function outdent() {
  const sel = task(chart.selected());
  if (!sel || sel.parent == null) return;
  const parent = task(sel.parent), gs = siblings(parent.parent), j = gs.findIndex(t => t.id === parent.id);
  run({ kind: 'move', id: sel.id, parent: parent.parent ?? null, order: between(parent.order, gs[j + 1]?.order) });
}
function moveBy(step) {
  const sel = task(chart.selected());
  if (!sel) return;
  const sibs = siblings(sel.parent), i = sibs.findIndex(t => t.id === sel.id), j = i + step;
  if (j < 0 || j >= sibs.length) return;
  const order = step < 0 ? between(sibs[j - 1]?.order, sibs[j].order) : between(sibs[j].order, sibs[j + 1]?.order);
  run({ kind: 'move', id: sel.id, parent: sel.parent ?? null, order });
}
function removeSelected() {
  const sel = task(chart.selected());
  if (!sel) return toast('Select a task first.');
  if (sel.id.startsWith('new:')) return run({ kind: 'remove', id: sel.id });
  run({ kind: 'set', id: sel.id, field: 'excluded', value: !sel.excluded });
  if (!sel.excluded) toast(sel.key + ' is excluded from the plan. The Jira issue stays; show it again with "Excluded issues".');
}

function setPredecessors(id, text) {
  const rows = S.result.rows;
  const find = token => {
    if (/^#?\d+$/.test(token)) return rows[Number(token.replace('#', '')) - 1]?.task.id;
    return plan().tasks.find(t => t.key === token)?.id;
  };
  const want = parsePredecessors(text, find, per()), keep = new Set(want.map(w => w.from));
  run({ kind: 'batch', cmds: [
    ...plan().links.filter(l => l.to === id && !keep.has(l.from)).map(l => ({ kind: 'unlink', from: l.from, to: l.to })),
    ...want.map(w => ({ kind: 'link', from: w.from, to: id, type: w.type, lag: w.lag }))
  ] });
}

async function editLink(from, to) {
  const l = plan().links.find(x => x.from === from && x.to === to);
  if (!l) return;
  const names = { FS: 'Finish-to-start', SS: 'Start-to-start', FF: 'Finish-to-finish', SF: 'Start-to-finish' };
  const choice = await dialog('Dependency', '<p>' + esc(label(from)) + ' → ' + esc(label(to)) + '</p>' +
    '<label>Type <select id="linkType">' + options(LINK_TYPES.map(t => [t, names[t]]), l.type) + '</select></label>' +
    '<label>Lag (working days, negative for lead) <input id="linkLag" type="number" step="0.25" value="' + Math.round(l.lag / per() * 100) / 100 + '"></label>',
    [['delete', 'Delete link'], ['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (choice === 'delete') run({ kind: 'unlink', from, to });
  if (choice === 'ok') {
    const lag = Math.round(Number($('linkLag').value) * per());
    if (!Number.isFinite(lag)) return toast('Lag must be a number.', 'error');
    run({ kind: 'link', from, to, type: $('linkType').value, lag });
  }
}

// ---------------------------------------------------------------- drawer

/** Description and newest comments of an issue, read once per drawer visit (S.notes caches them until the plan reloads). */
function notesHtml(id) {
  const n = S.notes.get(id);
  if (!n) return '<p class="muted">Loading…</p>';
  if (n.error) return '<p class="warn">' + esc(n.error) + '</p>';
  const para = text => esc(text).replace(/\n/g, '<br>');
  return (n.description ? '<div class="note">' + para(n.description) + '</div>' : '<p class="muted">No description.</p>') +
    (n.comments.length ? '<h4>Latest comments</h4>' + n.comments.map(c => '<div class="note"><b>' + esc(c.author) + '</b> <span class="muted">' + esc(fmtDate(String(c.created).slice(0, 10))) + '</span><br>' + para(c.text) + '</div>').join('') : '<p class="muted">No comments yet.</p>');
}
async function loadNotes(id) {
  if (S.notes.has(id)) return;
  S.notes.set(id, null);
  try { S.notes.set(id, await call('getNotes', { id })); } catch (e) { S.notes.set(id, { error: e.message }); }
  if (S.drawer === id && $('notesBox')) $('notesBox').innerHTML = notesHtml(id);
}
function openDrawer(id) { S.drawer = id ?? chart.selected(); if (!S.drawer) return toast('Select a task first.'); $('drawer').hidden = false; drawDrawer(); }
function drawDrawer() {
  const t = task(S.drawer), el = $('drawer'), teamDate = latestDates.has(t?.id) ? latestDates.get(t.id) : t?.jira?.teamDate;
  if (!t) { el.hidden = true; S.drawer = null; return; }
  const r = S.result.byId.get(t.id), p = per(), b = S.baseline?.get(t.id), summary = !!r?.summary;
  const row = (name, html) => '<div class="row"><span>' + name + '</span><div>' + html + '</div></div>';
  const preds = plan().links.filter(l => l.to === t.id), succs = plan().links.filter(l => l.from === t.id);
  // Each part folds; what was open stays open while the drawer redraws.
  const sec = (key, title, html, open) => '<details data-sec="' + key + '"' + ((S.ui.sec?.[key] ?? open) ? ' open' : '') + '><summary>' + title + '</summary>' + html + '</details>';
  const facts = (r ? row('Planned', fmtDate(r.startDate) + ' → ' + fmtDate(r.finishDate)) + row('Slack', 'total ' + formatDays(r.ts, p) + ', free ' + formatDays(r.fs, p) + (r.critical && !t.done ? ' · <b>critical</b>' : '')) : '') +
    (b ? row('Baseline', fmtDate(b[1]) + ' → ' + fmtDate(b[2])) : '') +
    (t.estimate || t.spent ? row('Effort', (t.estimate ? round(t.estimate / 60) + ' h estimated' : '') + (t.spent ? (t.estimate ? ', ' : '') + round(t.spent / 60) + ' h logged' : '')) : '');
  el.innerHTML = '<button class="close" id="drawerClose" aria-label="Close details">×</button>' +
    '<h3>' + esc(t.name) + '</h3>' + (t.external ? '<p class="notice">From another project: shown with its published Jira dates and never changed from here.</p>' : '') + '<div class="muted">' + (t.key ? '<button class="link" id="openIssue">' + esc(t.key) + '</button> · ' : 'Created in Jira when you save · ') + esc([t.type, t.status, t.assignee].filter(Boolean).join(' · ')) + '</div>' +
    // What the schedule says about the task comes first; the fields to change it follow.
    (facts ? '<div class="facts">' + facts + '</div>' : '') +
    (teamDate ? '<div class="facts">' + row('Requested finish', fmtDate(t.jira.due) || '—') + row('Team date', fmtDate(teamDate)) +
      (t.jira.due !== teamDate && !S.scenario && !t.done && !t.excluded && !t.external ? '<button id="reviewTeamDate">Review proposed date</button>' : '') + '</div>' : '') +
    (r?.warnings.length ? r.warnings.map(w => '<div class="warn">⚠ ' + esc(w) + '</div>').join('') : '') +
    sec('schedule', 'Schedule', row('Name', '<input type="text" data-f="name" value="' + esc(t.name) + '">') +
      (summary ? '' :
      row('Mode', '<select data-f="mode">' + options([['auto', 'Automatic (from links)'], ['manual', 'Manual (fixed dates)']], t.mode) + '</select>') +
      row('Duration', '<input type="text" data-f="duration" value="' + (t.milestone ? '0d' : formatDays(t.duration, p)) + '">') +
      (t.mode === 'manual' ? row('Start', '<input type="date" data-f="start" value="' + esc(t.start ?? r?.startDate ?? '') + '">') : '') +
      row('Milestone', '<input type="checkbox" data-f="milestone"' + (t.milestone ? ' checked' : '') + '>') +
      row('Progress', '<input type="number" min="0" max="100" data-f="progress" value="' + esc(t.progress ?? 0) + '"' + (t.done ? ' disabled title="Done in Jira"' : '') + '>')) +
      row('Deadline', '<input type="date" data-f="deadline" value="' + esc(t.deadline ?? '') + '">'), true) +
    (summary || t.external ? '' : sec('rules', 'Constraints and priority',
      row('Constraint', '<select data-x="ctype">' + options(CONSTRAINTS.map(c => [c, { ASAP: 'As soon as possible', ALAP: 'As late as possible', SNET: 'Start no earlier than', SNLT: 'Start no later than', FNET: 'Finish no earlier than', FNLT: 'Finish no later than', MSO: 'Must start on', MFO: 'Must finish on' }[c]]), cType(t)) + '</select>' +
        (['ASAP', 'ALAP'].includes(cType(t)) ? '' : '<input type="date" data-x="cdate" value="' + esc(t.constraint?.date ?? t.snet ?? '') + '">')) +
      row('Priority', '<input type="number" min="0" max="1000" data-x="priority" value="' + esc(t.priority ?? 500) + '" title="Higher priority tasks keep their dates when leveling">') +
      row('Estimate range', '<input type="number" data-x="low" min="0" max="100" style="width:30%" value="' + esc(t.range?.low ?? '') + '" placeholder="90"> % to <input type="number" data-x="high" min="100" style="width:30%" value="' + esc(t.range?.high ?? '') + '" placeholder="130"> %') +
      (t.milestone ? row('Stage gate', '<input type="checkbox" data-x="gate"' + (t.gate ? ' checked' : '') + '> ' + (t.gate ? esc(t.gate.status) : '')) : '')) +
      sec('people', 'Resources (' + (t.assignments?.length ?? 0) + ')', row('Task type', '<select data-x="ttype">' + options(TASK_TYPES.map(x => [x, x.replace('fixed-', 'Fixed ')]), t.taskType ?? 'fixed-units') + '</select> <label class="check"><input type="checkbox" data-x="effort"' + (t.effortDriven ? ' checked' : '') + '> Effort-driven</label>') +
      row('Work', '<input type="text" data-x="work" value="' + (t.work ? round(t.work / 60) + 'h' : '') + '" placeholder="e.g. 80h">') +
      '<table class="list">' + (t.assignments ?? []).map((a, i) => '<tr data-a="' + i + '"><td>' + esc(resName(a.resource)) + '</td><td><input type="number" data-a="units" min="0" max="1000" value="' + esc(a.units) + '" title="Units %"></td><td><select data-a="role">' + options(ROLES.map(x => [x, x]), a.role ?? 'contributor') + '</select></td><td><label class="check" title="Billable"><input type="checkbox" data-a="billable"' + (a.billable !== false ? ' checked' : '') + '>$</label></td><td><button class="icon" data-a="del" aria-label="Remove">×</button></td></tr>').join('') + '</table>' +
      row('Assign', '<select data-x="assign">' + options([['', 'Add a person…'], ...allPeople().filter(x => !(t.assignments ?? []).some(a => a.resource === x.id)).map(x => [x.id, x.name + (x.role ? ' · ' + x.role : '')])]) + '</select>'), true)) +
    sec('costs', 'Costs and pauses', (summary || t.external ? '' :
      (t.splits ?? []).map((g, i) => '<div class="row"><span>Pause</span><div>after ' + formatDays(g.at, p) + ' for ' + formatDays(g.gap, p) + ' <button class="link" data-split="' + i + '">remove</button></div></div>').join('') +
      row('Add pause', '<input type="text" data-x="splitAt" placeholder="after (e.g. 3d)" style="width:45%"> <input type="text" data-x="splitGap" placeholder="for (e.g. 2d)" style="width:45%">') +
      (t.costs ?? []).map((c, i) => '<div class="row"><span>' + esc(c.kind) + '</span><div>' + esc(c.name) + ': ' + Math.round(c.amount).toLocaleString() + (c.date ? ' on ' + c.date : '') + ' <button class="link" data-cost="' + i + '">remove</button></div></div>').join('') +
      row('Add cost', '<input type="text" data-x="costName" placeholder="name" style="width:40%"> <input type="number" data-x="costAmount" placeholder="amount" style="width:30%"> <select data-x="costKind" style="width:25%"><option value="fixed">fixed</option><option value="material">material</option></select>')) +
      row('Budget', '<input type="number" min="0" data-x="budget" value="' + esc(t.budget ?? '') + '">')) +
    (summary && !succs.length ? '' : sec('links', 'Dependencies (' + (preds.length + succs.length) + ')', (summary ? '' : '<h4>Predecessors</h4><table>' + preds.map(l => '<tr data-from="' + esc(l.from) + '"><td>' + esc(label(l.from)) + '</td><td><select data-l="type">' + options(LINK_TYPES.map(x => [x, x]), l.type) + '</select></td><td><input data-l="lag" type="number" step="0.25" title="Lag in days" value="' + Math.round(l.lag / p * 100) / 100 + '"></td><td><button class="icon" data-l="del" aria-label="Remove link">×</button></td></tr>').join('') + '</table>' +
      '<div class="row"><span>Add</span><div><input type="text" id="addPred" list="taskKeys" placeholder="Key or #row, e.g. ADMS-3 SS+2d"></div></div><datalist id="taskKeys">' + plan().tasks.filter(x => x.key && x.id !== t.id).slice(0, 2000).map(x => '<option value="' + esc(x.key) + '">' + esc(x.name) + '</option>').join('') + '</datalist>') +
      (succs.length ? '<h4>Successors</h4>' + succs.map(l => '<div>' + esc(linkText({ ...l, from: l.to }, label, p)) + '</div>').join('') : ''), true)) +
    (t.key && !t.external ? sec('notes', 'Description and comments', '<div id="notesBox">' + notesHtml(t.id) + '</div>' +
      '<textarea id="newComment" rows="3" placeholder="Add a comment to ' + esc(t.key) + '…" aria-label="New comment"></textarea><button id="addComment">Comment</button>', false) : '');
  for (const d of el.querySelectorAll('details[data-sec]')) d.ontoggle = () => { S.ui.sec = { ...S.ui.sec, [d.dataset.sec]: d.open }; if (d.dataset.sec === 'notes' && d.open) loadNotes(t.id); };
  if (el.querySelector('details[data-sec=notes][open]')) loadNotes(t.id);
  if ($('addComment')) $('addComment').onclick = async () => {
    const text = $('newComment').value.trim();
    if (!text) return;
    try { await call('addComment', { id: t.id, text }); S.notes.delete(t.id); $('newComment').value = ''; loadNotes(t.id); toast('Comment added to ' + t.key + '.'); } catch (e) { toast(e.message, 'error'); }
  };

  $('drawerClose').onclick = () => { S.drawer = null; el.hidden = true; };
  if ($('openIssue')) $('openIssue').onclick = () => openIssue(t.key);
  for (const input of el.querySelectorAll('[data-f]')) input.onchange = () => {
    const f = input.dataset.f, v = input.type === 'checkbox' ? input.checked : input.value;
    if (f === 'duration') {
      const m = parseDuration(v, p);
      if (!Number.isFinite(m)) return toast('Write a duration like 5, 5d, 4h or 2w.', 'error');
      return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'duration', value: m }, { kind: 'set', id: t.id, field: 'milestone', value: m === 0 }] });
    }
    if (f === 'progress') return run({ kind: 'set', id: t.id, field: f, value: Number(v) });
    if (f === 'mode') return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'mode', value: v }, ...(v === 'manual' && r ? [{ kind: 'set', id: t.id, field: 'start', value: r.startDate }] : [])] });
    if (f === 'milestone') return run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'milestone', value: v }, ...(!v && !t.duration ? [{ kind: 'set', id: t.id, field: 'duration', value: p }] : [])] });
    run({ kind: 'set', id: t.id, field: f, value: ['start', 'snet', 'deadline'].includes(f) ? v || undefined : v });
  };
  for (const tr of el.querySelectorAll('tr[data-from]')) {
    const from = tr.dataset.from, l = preds.find(x => x.from === from);
    tr.querySelector('[data-l=type]').onchange = e => run({ kind: 'link', from, to: t.id, type: e.target.value, lag: l.lag });
    tr.querySelector('[data-l=lag]').onchange = e => run({ kind: 'link', from, to: t.id, type: l.type, lag: Math.round(Number(e.target.value) * p) || 0 });
    tr.querySelector('[data-l=del]').onclick = () => run({ kind: 'unlink', from, to: t.id });
  }
  const x = name => el.querySelector('[data-x="' + name + '"]'), setP = patch => run({ kind: 'patch', id: t.id, patch });
  if (x('ctype')) x('ctype').onchange = e => setConstraint(t, e.target.value, x('cdate')?.value || t.constraint?.date || t.snet || r?.startDate);
  if (x('cdate')) x('cdate').onchange = e => setConstraint(t, cType(t), e.target.value);
  if (x('priority')) x('priority').onchange = e => setP({ priority: Math.max(0, Math.min(1000, Math.round(Number(e.target.value) || 0))) });
  for (const k of ['low', 'high']) if (x(k)) x(k).onchange = () => { const low = Number(x('low').value), high = Number(x('high').value); setP({ range: x('low').value === '' && x('high').value === '' ? undefined : { low: low || 90, high: high || 130 } }); };
  if (x('gate')) x('gate').onchange = e => setP({ gate: e.target.checked ? { status: 'pending' } : undefined });
  if (x('ttype')) x('ttype').onchange = e => setP({ taskType: e.target.value });
  if (x('effort')) x('effort').onchange = e => setP({ effortDriven: e.target.checked });
  if (x('work')) x('work').onchange = e => { const m = parseDuration(String(e.target.value).replace(/h$/i, '') + 'h', p); if (!Number.isFinite(m)) return toast('Write work in hours, e.g. 80h.', 'error'); setP(effortPatch(t, 'work', m)); };
  const assign = list => setP(effortPatch(t, 'assignments', list));
  if (x('assign')) x('assign').onchange = e => e.target.value && assign([...(t.assignments ?? []), { resource: e.target.value, units: 100, role: t.assignments?.length ? 'contributor' : 'primary' }]);
  for (const tr of el.querySelectorAll('tr[data-a]')) {
    const i = Number(tr.dataset.a), upd = patch => assign((t.assignments ?? []).map((a, j) => (j === i ? { ...a, ...patch } : a)));
    tr.querySelector('[data-a=units]').onchange = e => upd({ units: Math.max(0, Number(e.target.value) || 0) });
    tr.querySelector('[data-a=role]').onchange = e => setP({ assignments: t.assignments.map((a, j) => (j === i ? { ...a, role: e.target.value } : a)) });
    tr.querySelector('[data-a=billable]').onchange = e => setP({ assignments: t.assignments.map((a, j) => (j === i ? { ...a, billable: e.target.checked } : a)) });
    tr.querySelector('[data-a=del]').onclick = () => assign(t.assignments.filter((_, j) => j !== i));
  }
  if (x('splitGap')) x('splitGap').onchange = () => {
    const at = parseDuration(x('splitAt').value, p), gap = parseDuration(x('splitGap').value, p);
    if (!(at > 0 && at < t.duration && gap > 0)) return toast('A pause comes after some of the work (less than the duration) and lasts more than zero.', 'error');
    setP({ splits: [...(t.splits ?? []), { at, gap }].sort((a, b) => a.at - b.at) });
  };
  el.querySelectorAll('[data-split]').forEach(b => (b.onclick = () => setP({ splits: t.splits.filter((_, j) => j !== Number(b.dataset.split)) })));
  if (x('costAmount')) x('costAmount').onchange = () => {
    const name = x('costName').value.trim(), amount = Number(x('costAmount').value);
    if (!name || !Number.isFinite(amount)) return toast('A cost needs a name and an amount.', 'error');
    setP({ costs: [...(t.costs ?? []), { name, amount, kind: x('costKind').value }] });
  };
  el.querySelectorAll('[data-cost]').forEach(b => (b.onclick = () => setP({ costs: t.costs.filter((_, j) => j !== Number(b.dataset.cost)) })));
  if (x('budget')) x('budget').onchange = e => setP({ budget: e.target.value === '' ? undefined : Math.max(0, Number(e.target.value) || 0) });
  if ($('addPred')) $('addPred').onchange = e => {
    try { setPredecessors(t.id, [...preds.map(l => linkText(l, label, p)), e.target.value].join(', ')); } catch (err) { toast(err.message, 'error'); }
  };
}
const round = v => Math.round(v * 10) / 10;
const cType = t => t.constraint?.type ?? (t.snet ? 'SNET' : 'ASAP');
/** "Start no earlier than" stays in snet (as set by dragging); the other types live in constraint. */
function setConstraint(t, type, date) {
  if (!['ASAP', 'ALAP'].includes(type) && !date) return toast('Choose the constraint date.', 'error');
  run({ kind: 'patch', id: t.id, patch: type === 'SNET' ? { snet: date, constraint: undefined } : type === 'ASAP' ? { snet: undefined, constraint: undefined } : { snet: undefined, constraint: type === 'ALAP' ? { type } : { type, date } } });
}

// ---------------------------------------------------------------- save

function impactTable(items) {
  return '<div class="impact-scroll"><table class="data"><thead><tr><th>Task</th><th>Current finish</th><th>New finish</th><th>Impact</th></tr></thead><tbody>' +
    items.slice(0, 15).map(item => '<tr><td>' + esc(item.name) + '</td><td>' + (fmtDate(item.from) || '—') + '</td><td>' + (fmtDate(item.to) || '—') + '</td><td>' +
      (item.breaksAgreement ? '<strong>Agreed date changes</strong>' : item.milestone ? 'Milestone' : item.startChanged ? 'Start changes' : 'Finish changes') + '</td></tr>').join('') +
    '</tbody></table></div>' + (items.length > 15 ? '<p>' + (items.length - 15) + ' more tasks change dates.</p>' : '');
}

function drawTeamDates(el) {
  const pending = proposalsIn(planWithTeamDates());
  el.innerHTML = '<div class="row-actions"><h2>Team date proposals</h2><button type="button" data-refresh-team-dates>Refresh proposals</button></div>' + (pending.length
    ? '<p>Review proposed finishes and their effect on the schedule.</p><div class="impact-scroll"><table class="data"><thead><tr><th>Task</th><th>Requested finish</th><th>Team proposed</th><th>Plan forecast</th><th>Actions</th></tr></thead><tbody>' +
      pending.map(t => '<tr><td>' + esc(t.key + ' · ' + t.name) + '</td><td>' + (fmtDate(t.jira.due) || '—') + '</td><td><strong>' + fmtDate(t.jira.teamDate) + '</strong></td><td>' + (fmtDate(S.result.byId.get(t.id)?.finishDate) || '—') + '</td><td>' +
        '<button data-review-date="' + esc(t.id) + '">' + (stagedDates.get(t.id) === t.jira.teamDate && S.result.byId.get(t.id)?.finishDate === t.jira.teamDate ? 'Review staged date' : 'Review proposal') + '</button> <button data-focus-task="' + esc(t.id) + '">Open task</button></td></tr>').join('') +
      '</tbody></table></div>' : '<p>No team date proposals to review.</p>');
}

async function reviewTeamDate(id) {
  if (S.saving || S.scenario) return toast('Return to the live plan to review Team dates.');
  const reviewedPlan = plan(), withDates = planWithTeamDates(), t = withDates.tasks.find(t => t.id === id);
  const options = { absences: S.absences, today: today() }, preview = previewTeamDate(withDates, id, options);
  if (preview.reason) {
    if (await dialog('Review proposed date', '<p>' + esc(preview.reason) + '</p>', [['cancel', 'Close'], ['task', 'Open task', true]]) === 'task') focusTask(id);
    return;
  }
  const p = preview.command ? apply(withDates, preview.command).plan : withDates;
  const impact = dateImpact(p, preview.result, changes(S.loaded, p, preview.result, { accountOf }).update);
  const answer = await dialog('Review ' + label(id), '<div class="date-summary"><div><small>Requested finish</small><strong>' + (fmtDate(t.jira.due) || '—') + '</strong></div><div><small>Team proposed</small><strong>' + fmtDate(t.jira.teamDate) + '</strong></div><div><small>Project finish after change</small><strong>' + fmtDate(preview.result.finishDate) + '</strong></div></div>' +
    '<p>' + impact.length + ' task' + (impact.length === 1 ? '' : 's') + ' will have new dates in Jira.</p>' + impactTable(impact) + '<p class="muted">Stage the change, then ' + (needsApproval() ? 'submit the plan for approval.' : 'save the plan to Jira.') + '</p>', [['cancel', 'Cancel'], ['stage', 'Stage proposed date', true]]);
  if (answer !== 'stage' || plan() !== reviewedPlan) return;
  if (preview.command && !run(preview.command)) return;
  stagedDates.set(id, t.jira.teamDate);
  refresh();
  toast('Proposed date staged. ' + (needsApproval() ? 'Submit for approval when ready.' : 'Save to Jira when ready.'));
}

$('view').addEventListener('click', e => {
  const review = e.target.closest('[data-review-date]'), focus = e.target.closest('[data-focus-task]');
  const reload = e.target.closest('[data-refresh-team-dates]');
  if (reload && !S.saving) {
    reload.disabled = true;
    reload.textContent = 'Refreshing…';
    call('getTeamDates').then(({ dates }) => {
      latestDates = new Map(dates);
      refresh();
      toast('Team dates refreshed.');
    }).catch(err => toast(err.message, 'error')).finally(() => { reload.disabled = false; reload.textContent = 'Refresh proposals'; });
  }
  if (review) reviewTeamDate(review.dataset.reviewDate).catch(err => toast(err.message, 'error'));
  if (focus) focusTask(focus.dataset.focusTask);
});
$('drawer').addEventListener('click', e => {
  if (e.target.closest('#reviewTeamDate')) reviewTeamDate(S.drawer).catch(err => toast(err.message, 'error'));
});

async function save() {
  if (S.saving || !S.hist) return;
  if (S.scenario) return saveScenario();
  if (!changeCount(S.pending)) return toast('Nothing to save: Jira already has this plan.');
  S.saving = true; refresh();
  try {
    const scheduled = S.pending.update;
    const accepted = scheduled.filter(u => stagedDates.get(u.id) && stagedDates.get(u.id) === u.due).map(u => ({ id: u.id, date: u.due }));
    const impact = dateImpact(planWithTeamDates(), S.result, scheduled);
    const newTasks = S.pending.create.length;
    if (newTasks > 1 || impact.length > 1 || impact.some(i => i.milestone || i.breaksAgreement)) {
      const action = needsApproval() ? 'Submit for approval' : 'Save to Jira';
      const summary = '<div class="date-summary"><div><small>Dates changed</small><strong>' + impact.length + '</strong></div>' +
        (newTasks ? '<div><small>New Jira issues</small><strong>' + newTasks + '</strong></div>' : '') +
        '<div><small>Project finish</small><strong>' + fmtDate(S.result.finishDate) + '</strong></div></div>';
      if ((await dialog('Review schedule changes', summary + (impact.length ? impactTable(impact) : ''),
        [['cancel', 'Keep editing'], ['save', action, true]])) !== 'save') return;
    }
    for (let i = 0; i < accepted.length; i += 100) {
      const { changed } = await call('checkTeamDates', { proposals: accepted.slice(i, i + 100) });
      if (changed.length) {
        setTab('dates');
        toast('The Team date changed for ' + changed.map(label).join(', ') + '. Refresh proposals and review the latest date.', 'error');
        return;
      }
    }
    if (needsApproval()) return await submitForApproval(accepted);
    const audit = auditOf(S.pending), moved = S.settings.notifyDateChanges ? movedDates(S.pending) : [];
    const out = await saveAll({ call, rev: S.rev, loaded: S.loaded, plan: plan(), options: { absences: S.absences }, accountOf, teamDates: new Map(accepted.map(p => [p.id, p.date])), onProgress: (done, total) => drawStatus('Saving to Jira… ' + done + ' / ' + total) });
    S.rev = out.rev; S.loaded = out.loaded; S.hist.reset(out.plan);
    for (const t of out.loaded.tasks) if (stagedDates.get(t.id) === t.jira?.due) stagedDates.delete(t.id);
    await saveImportedBaseline(out.ids);
    call('appendAudit', audit).catch(e => console.error('appendAudit', e)); // the save itself went through
    const refused = new Set(out.failed.map(f => f.what)), tell = moved.filter(m => !refused.has(m.key));
    if (tell.length) noticeDateChanges(tell).then(n => n && toast(n + ' issues did not get the comment about their new dates.', 'error'), e => toast('People were not told about the new dates: ' + e.message, 'error'));
    publishLoad();
    if (S.publishing && !out.failed.length) { call('decideScenario', { id: S.publishing, decision: 'published' }).then(r => (S.scenarios = r.scenarios)).catch(() => {}); S.publishing = null; }
    const made = out.planned ? '<p><b>' + out.created + '</b> of ' + out.planned + ' new tasks are now Jira issues.</p>' : '';
    const items = list => '<ul>' + list.slice(0, 50).map(f => '<li><b>' + esc(f.what) + '</b> · ' + esc(f.error) +
      (f.id && task(f.id) ? ' <button value="task|' + esc(f.id) + '">Open task</button>' : '') + '</li>').join('') + '</ul>' + (list.length > 50 ? '<p>…and ' + (list.length - 50) + ' more.</p>' : '');
    if (out.failed.length) {
      const choice = await dialog('Some changes were not saved', made + '<p>Open a task to fix the issue, then save again. Your pending changes are still in the plan.</p>' + items(out.failed) + (out.warnings.length ? '<p>Other changes saved with warnings.</p>' + items(out.warnings) : ''));
      if (choice?.startsWith('task|')) focusTask(choice.slice(5));
    } else if (out.warnings.length) await dialog('Saved to Jira', made + '<p>Saved, but worth a look:</p>' + items(out.warnings));
    else toast(out.planned ? 'Saved to Jira: all ' + out.planned + ' new tasks are Jira issues.' : 'Saved to Jira.');
  } catch (e) {
    if (e.code === 'stale' && (await mergeWithNewer())) return;
    if (e.code === 'stale') {
      const c = await dialog('Someone else saved this plan', '<p>' + esc(e.message) + '</p>' + (S.conflicts?.length ? '<p>You both changed:</p><ul>' + S.conflicts.slice(0, 30).map(id => '<li>' + esc(label(id)) + '</li>').join('') + '</ul>' : ''), [['export', 'Export my version (JSON)'], ['reload', 'Reload', true]]);
      if (c === 'export') exportAs('json');
      else if (c === 'reload') { S.saving = false; return load(); }
    } else toast(e.message, 'error');
  } finally { S.saving = false; refresh(); }
}

/** Comments on issues whose dates moved, CHUNK.notice per call so a big reschedule never runs past a call's time. Returns how many failed. */
async function noticeDateChanges(items) {
  let failed = 0;
  for (let i = 0; i < items.length; i += CHUNK.notice) failed += (await call('noticeDateChanges', { items: items.slice(i, i + CHUNK.notice) })).failed?.length ?? 0;
  return failed;
}
/** All of the project's worklogs, a page per call. */
async function allActuals() {
  const out = [];
  for (let pageToken; ;) {
    const r = await call('getActuals', pageToken ? { pageToken } : {});
    out.push(...r.actuals);
    if (!(pageToken = r.nextPageToken)) return out;
  }
}

/** Someone saved first: when we changed different tasks, take their plan and put my edits back on top. True when merged. */
async function mergeWithNewer() {
  S.conflicts = [];
  try {
    const res = await call('getPlan'), log = S.hist.log;
    const r = rebaseEdits({ loaded: S.loaded, fresh: res.plan, current: plan(), log });
    if (!r.ok) { S.conflicts = r.conflicts; return false; }
    S.saving = false;
    const mine = backupOf(plan(), S.settings);
    await load(res);
    if (!run({ kind: 'batch', cmds: log })) { download(fileBase() + '-my-changes.json', JSON.stringify(mine, null, 1), 'application/json'); toast('Your changes could not be put back; they were downloaded as a JSON backup to restore.', 'error'); return true; }
    toast('Someone else saved meanwhile. Your changes were put on top of theirs (different tasks). Review the plan, then Save.');
    return true;
  } catch (e) { console.warn('merge', e); return false; }
}

/** Saved issues whose planned start or finish moves, for the comment that tells their watchers. */
function movedDates(c) {
  const byId = new Map(S.loaded.tasks.map(t => [t.id, t]));
  return c.update.flatMap(u => {
    const was = byId.get(u.id)?.jira, from = { start: was?.start ?? null, due: was?.due ?? null }, to = { start: u.start ?? null, due: u.due ?? null };
    return was && (from.start !== to.start || from.due !== to.due) ? [{ id: u.id, key: u.key, from, to }] : [];
  });
}

/** What a save changes, for the change history. */
function auditOf(c) {
  const byId = new Map(S.loaded.tasks.map(t => [t.id, t])), entries = [];
  for (const u of c.update) {
    const was = byId.get(u.id);
    if (!was) continue;
    if (u.start !== (was.jira?.start ?? null)) entries.push({ key: u.key, field: 'start', from: was.jira?.start ?? '', to: u.start ?? '' });
    if (u.due !== (was.jira?.due ?? null)) entries.push({ key: u.key, field: 'finish', from: was.jira?.due ?? '', to: u.due ?? '' });
    if (u.name) entries.push({ key: u.key, field: 'name', from: was.jira?.summary ?? '', to: u.name });
  }
  const summary = [c.create.length && c.create.length + ' new', c.update.length && c.update.length + ' issues updated', c.linkAdd.length && c.linkAdd.length + ' links added', c.linkRemove.length && c.linkRemove.length + ' links removed'].filter(Boolean).join(', ');
  return { summary: 'Saved: ' + summary, changes: entries };
}

// ---------------------------------------------------------------- scenarios and approvals

const FIELDS3 = ['name', 'duration', 'mode', 'start', 'snet', 'constraint', 'deadline', 'parent', 'order', 'assignments', 'milestone', 'excluded', 'levelDelay'];
const touched = cmds => [...new Set(cmds.flatMap(c => (c.kind === 'batch' ? touched(c.cmds) : [c.id, c.task?.id, c.to].filter(Boolean))))];
/** The fields of the tasks a list of edits touches, as Jira holds them now: the base of a three-way merge. */
const baseOf = cmds => Object.fromEntries(touched(cmds).map(id => S.loaded.tasks.find(t => t.id === id)).filter(Boolean).map(t => [t.id, Object.fromEntries(FIELDS3.map(f => [f, t[f] ?? null]).concat([['links', S.loaded.links.filter(l => l.to === t.id).map(l => l.from + l.type + l.lag).sort().join()]]))]));

async function submitForApproval(teamDates) {
  const c = await dialog('Submit for approval', '<p>Changes to this plan need a project admin\'s approval. Your ' + S.hist.log.length + ' edits are kept as a change request until approved; Jira is not changed yet.</p><label>Name <input id="crName" value="Change ' + today() + '"></label><label>Why <textarea id="crNote"></textarea></label>', [['cancel', 'Cancel'], ['ok', 'Submit', true]]);
  if (c !== 'ok') return;
  try {
    const cmds = S.hist.log, r = await call('saveScenario', { scenario: { name: $('crName').value, note: $('crNote').value, cmds, base: baseOf(cmds), status: 'submitted', baseRev: S.rev, teamDates } });
    for (const { id } of teamDates) stagedDates.delete(id);
    S.scenarios = r.scenarios; S.hist.reset(S.loaded); refresh();
    toast('Submitted for approval. Find it under History & approvals.');
  } catch (e) { toast(e.message, 'error'); }
}
async function newScenario() {
  const c = await dialog('New scenario', '<p>Edits in a scenario stay out of Jira. Compare it with the live plan, keep it for later, or have a project admin publish it.</p><label>Name <input id="scName" value="What-if ' + today() + '"></label>', [['cancel', 'Cancel'], ['ok', 'Start', true]]);
  if (c !== 'ok') return;
  enterScenario({ id: null, name: $('scName').value, status: 'draft' }, []);
}
async function openScenario(id) {
  const { scenario } = await call('getScenario', { id });
  enterScenario(scenario, scenario.cmds, scenario.base);
}
function enterScenario(meta, cmds, base) {
  if (!S.scenario) S.liveHist = S.hist;
  S.hist = history(S.liveHist.plan);
  const failed = [];
  for (const c of cmds) try { S.hist.run(c); } catch (e) { failed.push(e.message); }
  S.scenario = { ...meta, base: base ?? baseOf(cmds) };
  drawScenarioBar(failed);
  setTab('gantt');
}
function exitScenario() { S.hist = S.liveHist; S.liveHist = null; S.scenario = null; drawScenarioBar(); refresh(); }
function drawScenarioBar(failed = []) {
  const bar = $('scenarioBar');
  bar.hidden = !S.scenario;
  if (!S.scenario) return;
  const live = schedule(S.liveHist.plan, { today: today(), absences: S.absences }).finishDate;
  bar.innerHTML = '<b>Scenario: ' + esc(S.scenario.name) + '</b><span>' + esc(S.scenario.status) + ' · finish here <b id="scFinish"></b> vs live ' + fmtDate(live) + '</span>' + (failed.length ? '<span class="warn">' + failed.length + ' edits no longer apply</span>' : '') +
    '<button id="scSave">Save scenario</button>' + (S.canAdmin ? '<button id="scPublish" class="primary">Publish into the plan…</button>' : S.scenario.status === 'draft' ? '<button id="scSubmit">Submit for approval</button>' : '') + '<button id="scExit">Back to the live plan</button>';
  $('scSave').onclick = saveScenario;
  $('scExit').onclick = exitScenario;
  if ($('scPublish')) $('scPublish').onclick = publishScenario;
  if ($('scSubmit')) $('scSubmit').onclick = () => saveScenario('submitted');
  queueMicrotask(() => { if ($('scFinish')) $('scFinish').textContent = fmtDate(S.result.finishDate); });
}
async function saveScenario(status) {
  try {
    const cmds = S.hist.log, r = await call('saveScenario', { scenario: { id: S.scenario.id, name: S.scenario.name, cmds, base: S.scenario.base && Object.keys(S.scenario.base).length ? { ...baseOf(cmds), ...S.scenario.base } : baseOf(cmds), status: typeof status === 'string' ? status : S.scenario.status, baseRev: S.rev, teamDates: S.scenario.teamDates } });
    S.scenarios = r.scenarios; S.scenario = { ...S.scenario, ...r.scenario }; drawScenarioBar(); toast('Scenario saved (not in Jira).');
  } catch (e) { toast(e.message, 'error'); }
}
/** Three-way merge: tasks Jira changed since the scenario's base are conflicts; the admin decides whether the scenario wins. */
async function publishScenario() {
  const cmds = S.hist.log, base = S.scenario.base ?? {}, now = baseOf(cmds);
  const conflicts = Object.keys(base).filter(id => JSON.stringify(base[id]) !== JSON.stringify(now[id]));
  const c = await dialog('Publish scenario', '<p>' + cmds.length + ' edits will be applied to the live plan. You then review them and Save to write them to Jira.</p>' +
    (conflicts.length ? '<p><b>' + conflicts.length + ' tasks changed in the live plan since this scenario started:</b> ' + esc(conflicts.map(label).join(', ')) + '. Choose whether the scenario\'s edits to them win.</p>' : '<p>No conflicts: nothing it touches changed in the live plan.</p>'),
    conflicts.length ? [['cancel', 'Cancel'], ['skip', 'Keep live values for those'], ['ok', 'Scenario wins', true]] : [['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (c !== 'ok' && c !== 'skip') return;
  const skip = new Set(c === 'skip' ? conflicts : []), id = S.scenario.id, teamDates = S.scenario.teamDates ?? [];
  exitScenario();
  const failed = [];
  for (const cmd of cmds) { if (touched([cmd]).some(x => skip.has(x))) continue; try { S.hist.run(cmd); } catch (e) { failed.push(e.message); } }
  for (const p of teamDates) if (!skip.has(p.id)) stagedDates.set(p.id, p.date);
  S.publishing = id;
  refresh();
  toast('Applied ' + (cmds.length - failed.length) + ' edits' + (failed.length ? ' (' + failed.length + ' no longer apply)' : '') + '. Review, then Save to publish to Jira.');
}

// ---------------------------------------------------------------- baselines

function drawBaselines() {
  $('baseline').innerHTML = options([['', 'None'], ...S.baselines.map(b => [b.id, b.name + ' (' + fmtDate(b.at) + ')'])], S.baselineId);
  $('deleteBaseline').hidden = !S.baselineId;
}
async function showBaseline(id) {
  S.baselineId = id; S.baseline = null;
  if (id) S.baseline = new Map((await call('getBaseline', { id })).rows.map(r => [r[0], r]));
  drawBaselines(); refresh();
}
async function saveBaseline() {
  if (S.pending.create.length) return toast('Save the new tasks to Jira first, so the baseline can refer to their issues.', 'error');
  const c = await dialog('Save baseline', '<p>A baseline is a snapshot of today\'s planned dates, kept to compare against later.</p><label>Name <input id="baselineName" value="Baseline ' + (S.baselines.length + 1) + '"></label>', [['cancel', 'Cancel'], ['ok', 'Save baseline', true]]);
  if (c !== 'ok') return;
  const costs = taskCosts(plan(), S.result, S.resources);
  const rows = [...S.result.byId.entries()].filter(([id]) => !id.startsWith('new:') && !task(id)?.external).map(([id, r]) => [id, r.startDate, r.finishDate, r.finish - r.start, Math.round(costs.get(id)?.total ?? 0)]);
  try {
    const { baseline } = await call('saveBaseline', { name: $('baselineName').value, rows });
    S.baselines.push(baseline);
    await showBaseline(baseline.id);
    toast('Baseline saved.');
  } catch (e) { toast(e.message, 'error'); }
}
/** An imported file's baseline refers to new tasks; it is stored once all of them are Jira issues. */
async function saveImportedBaseline(ids) {
  const b = S.importBaseline;
  if (!b) return;
  b.rows = b.rows.map(([id, ...r]) => [ids[id] ?? id, ...r]);
  if (b.rows.some(r => r[0].startsWith('new:') && task(r[0]))) return; // some still unsaved: wait for the next save
  S.importBaseline = null;
  const rows = b.rows.filter(r => !r[0].startsWith('new:')); // tasks undone before saving
  if (!rows.length) return;
  try {
    const { baseline } = await call('saveBaseline', { name: b.name, rows });
    S.baselines.push(baseline); drawBaselines();
  } catch (e) { toast('The file\'s baseline was not saved: ' + e.message, 'error'); }
}
async function deleteBaseline() {
  const b = S.baselines.find(x => x.id === S.baselineId);
  if (!b || (await dialog('Delete baseline', '<p>Delete "' + esc(b.name) + '"? This cannot be undone.</p>', [['cancel', 'Cancel'], ['ok', 'Delete', true]])) !== 'ok') return;
  try { S.baselines = (await call('deleteBaseline', { id: b.id })).baselines; await showBaseline(''); } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- import / export

const fileBase = () => (plan().tasks.find(t => t.key)?.key.split('-')[0] ?? 'plan') + '-' + today();
function exportAs(kind) {
  if (kind === 'xml') download(fileBase() + '.xml', toMspdi(plan(), S.result, fileBase(), allPeople()), 'application/xml');
  if (kind === 'csv') download(fileBase() + '.csv', toCsv(plan(), S.result), 'text/csv');
  if (kind === 'xlsx') download(fileBase() + '.xlsx', toXlsx(tableOf(plan(), S.result), app.projectKey()), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  if (kind === 'json') download(fileBase() + '.json', JSON.stringify(backupOf(plan(), S.settings), null, 1), 'application/json');
  if (kind === 'template') saveTemplate();
}
/** The plan as a reusable outline (no Jira ids): the same shape the importers produce. */
function outlineOf() {
  const rows = S.result.rows.filter(o => !o.task.external);
  return { tasks: rows.map(o => ({ ref: o.task.id, level: o.depth + 1, name: o.task.name, duration: o.task.duration, milestone: !!o.task.milestone, mode: o.task.mode, deadline: undefined })),
    links: plan().links.filter(l => !task(l.from)?.external).map(({ from, to, type, lag }) => ({ from, to, type, lag })) };
}
async function saveTemplate() {
  if (!S.canAdmin) return toast('Project admins save templates.', 'error');
  const c = await dialog('Save as template', '<p>Saves the outline, durations and dependencies (not dates, people or Jira issues) for new projects to start from.</p><label>Name <input id="tplName" value="' + esc(app.projectKey()) + ' template"></label>', [['cancel', 'Cancel'], ['ok', 'Save template', true]]);
  if (c !== 'ok') return;
  try { await call('saveTemplate', { name: $('tplName').value, outline: outlineOf() }); toast('Template saved.'); } catch (e) { toast(e.message, 'error'); }
}
async function fromTemplate() {
  const { templates } = await call('listTemplates');
  if (!templates.length) return toast('No templates yet. A project admin can save one from Export.');
  // Its author or a Jira administrator may delete a template (checked again by deleteTemplate).
  const mayDelete = t => S.roles?.siteAdmin || t.by === S.me;
  const c = await dialog('New tasks from a template', '<label>Template <select id="tplPick">' + options(templates.map(t => [t.id, t.name + ' (' + t.count + ' tasks)'])) + '</select></label><p class="muted">The tasks are added at the end of the plan and become Jira issues when you save.</p>',
    [...(templates.some(mayDelete) ? [['delete', 'Delete template']] : []), ['cancel', 'Cancel'], ['ok', 'Add tasks', true]]);
  if (c === 'delete') {
    const t = templates.find(x => x.id === $('tplPick').value);
    if ((await dialog('Delete template', '<p>Delete "' + esc(t.name) + '" for every project? This cannot be undone.</p>', [['cancel', 'Cancel'], ['ok', 'Delete', true]])) !== 'ok') return;
    try { await call('deleteTemplate', { id: t.id }); toast('Template deleted.'); } catch (e) { toast(e.message, 'error'); }
    return;
  }
  if (c !== 'ok') return;
  const { template } = await call('getTemplate', { id: $('tplPick').value }), { cmd, count } = importCommand(template.outline, plan());
  run(cmd); toast('Added ' + count + ' tasks from the template.');
}
async function addRecurring() {
  const c = await dialog('Recurring task', '<label>Name <input id="recName" value="Weekly progress meeting"></label><label>Duration <input id="recDur" value="2h"></label>' +
    '<label>Repeats <select id="recEvery"><option value="week">Weekly</option><option value="month">Monthly</option><option value="day">Daily</option></select></label><label>Every <input id="recInt" type="number" min="1" value="1"> (weeks, months or days)</label>' +
    '<label>From <input type="date" id="recStart" value="' + (today() > plan().projectStart ? today() : plan().projectStart) + '"></label><label>Until <input type="date" id="recUntil" value="' + S.result.finishDate + '"></label>', [['cancel', 'Cancel'], ['ok', 'Add', true]]);
  if (c !== 'ok') return;
  try {
    const dates = occurrences({ start: $('recStart').value, every: $('recEvery').value, interval: Number($('recInt').value) || 1, until: $('recUntil').value });
    const duration = parseDuration($('recDur').value, per());
    if (!dates.length || !Number.isFinite(duration)) throw new Error('Check the dates and the duration.');
    const top = Math.max(0, ...plan().tasks.filter(t => t.parent == null).map(t => t.order ?? 0)) + 1;
    run(recurringCommand({ name: $('recName').value, duration, dates, parent: null, order: top }, 'new:r' + Date.now().toString(36)));
    toast('Added ' + dates.length + ' occurrences under one summary task.');
  } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- saved views and grouping

function drawViewMenus() {
  const mine = S.view.saved ?? [], shared = S.sharedViews ?? [];
  const item = (v, text) => '<button data-view="' + v + '">' + esc(text) + '</button>';
  $('views').innerHTML = mine.map((v, i) => item('m:' + i, v.name)).join('') + shared.map((v, i) => item('s:' + i, v.name + ' (shared)')).join('') +
    '<hr>' + item('save', 'Save current view…') + (S.canAdmin ? item('share', 'Share current view with the project…') : '') + (mine.length ? item('delete', 'Delete one of my views…') : '');
  $('groupBy').innerHTML = options([['', 'None (WBS outline)'], ...Object.entries(GROUPS)], S.view.groupBy);
}
const viewNow = name => ({ name, columns: S.view.columns, zoom: S.view.zoom, groupBy: S.view.groupBy, formulas: S.view.formulas, filterText: $('filterText').value, quick: $('quick').value, critical: $('critical').checked });
function useView(v) {
  Object.assign(S.view, { columns: v.columns, zoom: v.zoom, groupBy: v.groupBy ?? '', formulas: v.formulas ?? [] });
  $('filterText').value = v.filterText ?? ''; $('quick').value = v.quick ?? ''; $('critical').checked = v.critical !== false; $('zoom').value = v.zoom;
  chart.setZoom(v.zoom); drawViewMenus(); saveView(); refresh();
}
$('views').onclick = async e => {
  const v = e.target.closest('[data-view]')?.dataset.view;
  if (!v) return;
  if (v.startsWith('m:')) return useView(S.view.saved[Number(v.slice(2))]);
  if (v.startsWith('s:')) return useView(S.sharedViews[Number(v.slice(2))]);
  if (v === 'save' || v === 'share') {
    if ((await dialog(v === 'share' ? 'Share view' : 'Save view', '<label>Name <input id="viewName" value="View ' + ((S.view.saved?.length ?? 0) + 1) + '"></label>', [['cancel', 'Cancel'], ['ok', 'Save', true]])) !== 'ok') return;
    if (v === 'save') { S.view.saved = [...(S.view.saved ?? []), viewNow($('viewName').value)].slice(-20); saveView(); }
    else try { S.sharedViews = (await call('saveSharedViews', { views: [...S.sharedViews, viewNow($('viewName').value)] })).sharedViews; } catch (err) { return toast(err.message, 'error'); }
    drawViewMenus(); toast('View saved.');
  }
  if (v === 'delete') {
    if ((await dialog('Delete a view', '<label>View <select id="viewDel">' + options(S.view.saved.map((x, i) => [i, x.name])) + '</select></label>', [['cancel', 'Cancel'], ['ok', 'Delete', true]])) !== 'ok') return;
    S.view.saved = S.view.saved.filter((_, i) => i !== Number($('viewDel').value)); saveView(); drawViewMenus();
  }
};
$('groupBy').onchange = e => { S.view.groupBy = e.target.value; saveView(); refresh(); };
/**
 * Fills this project with the demo plan: its people as generic resources, the tasks with assignments, costs and gates, then the risks.
 * Tasks already here under the demo's names (e.g. imported from a file) get the details instead of being added twice.
 */
async function loadDemo() {
  if (!S.canAdmin || !S.roles.manageResources) return toast('Loading the demo needs a project admin who also manages the resource directory.', 'error');
  if (S.scenario || changeCount(S.pending)) return toast('Save or undo your changes first.', 'error');
  // A phase and its closing milestone can share a name ("Go-live"), so milestones are told apart.
  const nameKey = t => t.name + (t.milestone ? ' ◆' : ''), byName = () => new Map(plan().tasks.filter(t => !t.excluded).map(t => [nameKey(t), t]));
  const demo = demoOutline(), have = byName(), enrich = demo.tasks.every(t => have.has(nameKey(t)));
  const risks = demo.risks.filter(r => !S.raid.some(x => x.name === r.name));
  const c = await dialog('Load the demo project', '<p>' + (enrich ? 'The demo tasks are already in this plan; they get people, costs and gates.' : '<b>' + demo.tasks.length + '</b> tasks are added to this plan.') +
    ' <b>' + demo.resources.length + '</b> demo people go into the resource directory and <b>' + risks.length + '</b> risks and changes are logged.</p><p>The tasks and risks are saved as Jira issues in this project right away.</p>',
    [['cancel', 'Cancel'], ['ok', 'Load demo', true]]);
  if (c !== 'ok') return;
  const { resources, resourcesRev } = await call('getOrg');
  await call('saveResources', { resources: [...resources.filter(r => !demo.resources.some(d => d.id === r.id)), ...demo.resources], rev: resourcesRev });
  await load(); // the plan with the new people
  const detail = ({ assignments, work, costs, gate, deadline, progress }) => ({ assignments, work, costs, gate, deadline, progress });
  if (enrich) run({ kind: 'batch', cmds: demo.tasks.filter(t => t.duration || t.milestone).map(t => ({ kind: 'patch', id: have.get(nameKey(t)).id, patch: JSON.parse(JSON.stringify(detail(t))) })) }); // JSON drops the unset fields
  else {
    const { cmd } = importCommand(demo, plan());
    cmd.cmds.forEach((x, i) => { if (x.kind === 'add' && demo.tasks[i].gate) x.task.gate = demo.tasks[i].gate; }); // the adds come first, in task order
    run(cmd);
  }
  await save();
  if (changeCount(S.pending)) return toast('The demo tasks are not saved yet, so the risks were not added. Save, then load the demo again.', 'error');
  // Risks point at Jira issues, so they follow the save.
  const now = byName();
  for (const r of risks) await call('createRaid', { kind: r.kind, name: r.name, raid: { ...r.raid, tasks: r.raid.tasks.map(n => now.get(n)?.id).filter(Boolean) } });
  await load();
  toast('Demo project loaded.');
}
/** TFS work items (progress) or charged hours (worklogs) from a JSON or CSV file; the same data a script can post to the web trigger. */
async function importExternal() {
  if (!S.canAdmin) return toast('Project admins import work items and charged hours.', 'error');
  if (S.scenario || changeCount(S.pending)) return toast('Save or undo your changes first.', 'error');
  const text = await pickFile('.json,.csv,.txt');
  if (text == null) return;
  const data = /^\s*\{/.test(text) ? JSON.parse(text) : payloadFromTable(parseRecords(text)), items = data.workItems ?? [];
  // Added up over the whole file: the server adds up rows of one person, day and issue only within one request.
  const hours = mergeHours((data.hours ?? []).map(checkHours));
  const c = await dialog('Import work items and charged hours', '<p>' + (items.length ? '<b>' + items.length + '</b> work items set the progress of the Jira issues they name. ' : '') +
    (hours.length ? '<b>' + hours.length + '</b> rows of charged hours become worklogs on those issues, logged by the app. ' : '') +
    'Only issues of this project are touched, and Jira is updated right away. Importing the same file again changes nothing.</p>', [['cancel', 'Cancel'], ['ok', 'Import', true]]);
  if (c !== 'ok') return;
  const sum = { progress: { updated: 0, unchanged: 0 }, hours: { created: 0, updated: 0, unchanged: 0 }, skipped: [] };
  // The server takes MAX_RECORDS issues or rows at a time; an issue's work items always go together.
  const hourBatches = Array.from({ length: Math.ceil(hours.length / MAX_RECORDS) }, (_, i) => hours.slice(i * MAX_RECORDS, (i + 1) * MAX_RECORDS));
  for (const [batches, field] of [[workItemBatches(items), 'workItems'], [hourBatches, 'hours']])
    for (const batch of batches) {
      const r = await call('importExternal', { payload: { source: data.source ?? 'file', [field]: batch } });
      for (const g of ['progress', 'hours']) for (const k of Object.keys(sum[g])) sum[g][k] += r[g][k];
      sum.skipped.push(...r.skipped);
    }
  await load();
  await dialog('Import finished', '<p>Progress: <b>' + sum.progress.updated + '</b> tasks updated, ' + sum.progress.unchanged + ' already up to date.<br>Charged hours: <b>' + sum.hours.created + '</b> worklogs added, ' + sum.hours.updated + ' changed, ' + sum.hours.unchanged + ' already in Jira.</p>' +
    (sum.skipped.length ? '<p>Not imported or worth a look:</p><ul>' + sum.skipped.slice(0, 50).map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : ''));
}
async function importFrom(kind) {
  if (kind === 'external') return importExternal().catch(e => toast(e.message, 'error'));
  if (kind === 'template') return fromTemplate().catch(e => toast(e.message, 'error'));
  if (kind === 'demo') return loadDemo().catch(e => toast(e.message, 'error'));
  const text = await pickFile(kind === 'xml' ? '.xml' : kind === 'csv' ? '.csv,.txt' : kind === 'xlsx' ? '.xlsx' : '.json', kind === 'xlsx');
  if (text == null) return;
  try {
    if (kind === 'json') {
      const { cmd, matched, missing } = restoreCommand(JSON.parse(text), plan());
      if ((await dialog('Restore backup', '<p>Restores dates, durations, links and the outline of <b>' + matched + '</b> issues' + (missing ? '; ' + missing + ' issues in the backup are not in this plan and are skipped' : '') + '. You can undo it, and nothing reaches Jira until you save.</p>', [['cancel', 'Cancel'], ['ok', 'Restore', true]])) === 'ok') run(cmd);
      return;
    }
    if (kind === 'xml' && S.scenario) return toast('Leave the scenario first: an MS Project file updates the live plan.', 'error');
    let parsed = kind === 'xml' ? parseMspdi(text) : kind === 'xlsx' ? parseTable(await readXlsx(text), per()) : parseCsv(text, per());
    // A plan that already has issues: the file may be one imported (or exported) before. Adding it again would duplicate its issues.
    let mode = 'new';
    if (kind === 'xml' && plan().tasks.some(t => t.key && !t.external)) {
      mode = await dialog('Import Microsoft Project plan', '<p>Does this file update this plan\'s Jira issues, or add new tasks?</p><ul>' +
        '<li><b>Update existing issues</b>: you confirm which issue each task is; same names and keys from an export are filled in. Use it for a file imported before.</li>' +
        '<li><b>Add as new tasks</b>: every task becomes a new Jira issue. Importing the same file twice this way duplicates its issues.</li></ul>',
        [['cancel', 'Cancel'], ['new', 'Add as new tasks'], ['update', 'Update existing issues', true]]);
      if (mode !== 'new' && mode !== 'update') return;
    }
    if (parsed.people?.length && !(parsed = await matchPeople(parsed))) return;
    if (mode === 'update') {
      const reviewed = await reviewImportedIssues(parsed);
      if (!reviewed) return;
      if (!reviewed.tasks.length) return toast('No task was matched to an issue; nothing changed.', 'error');
      return await updateFromFile(reviewed);
    }
    const { cmd, count, links, dropped, ids } = importCommand(parsed, plan());
    const cal = parsed.calendar, base = parsed.baseline ?? [], assigned = parsed.tasks.filter(t => t.assignments?.some(a => !a.resource.startsWith('file:'))).length, open = parsed.tasks.filter(t => t.assignments?.some(a => a.resource.startsWith('file:'))).length;
    const c = await dialog('Import ' + ({ xml: 'Microsoft Project plan', xlsx: 'Excel sheet', csv: 'CSV' })[kind],
      '<p><b>' + count + '</b> tasks and <b>' + links + '</b> dependencies' + (parsed.name ? ' from "' + esc(parsed.name) + '"' : '') + '. They are added at the end of the plan and become Jira issues when you save.</p>' +
      (assigned ? '<p><b>' + assigned + '</b> tasks get their people; the person with the biggest share becomes the Jira assignee, the others contribute.</p>' : '') +
      (open ? '<p><b>' + open + '</b> tasks keep names not matched yet. Select the tasks and use <b>Edit selected… → Replace person</b> later.</p>' : '') +
      (parsed.tasks.some(t => t.description) ? '<p>Notes, custom fields and costs from the file go into each new issue\'s description.</p>' : '') +
      (base.length ? '<p>The file\'s baseline (' + base.length + ' tasks) is saved as baseline "' + esc(parsed.name || 'MS Project') + '" once the tasks are saved to Jira.</p>' : '') +
      (dropped ? '<p class="muted">' + dropped + ' links to summary tasks are left out: summaries here take their dates from their subtasks and cannot have links. Link the tasks inside them instead.</p>' : '') +
      (parsed.skipped.length ? '<p>Not imported, and why:</p><ul>' + parsed.skipped.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
      (cal && S.canAdmin ? '<label class="check"><input type="checkbox" id="useCal"> Also use the file\'s calendar (' + cal.week.filter(Boolean).length + ' working days a week, ' + cal.holidays.length + ' holidays)' + (parsed.projectStart ? ' and start date ' + esc(parsed.projectStart) : '') + ' for this project</label>' : ''),
      [['cancel', 'Cancel'], ['ok', 'Import ' + count + ' tasks', true]]);
    if (c !== 'ok') return;
    if ($('useCal')?.checked) {
      const { settings } = await call('saveSettings', { settings: { ...S.settings, calendar: cal, ...(parsed.projectStart ? { projectStart: parsed.projectStart } : {}) } });
      S.settings = settings;
      S.hist.reset({ ...plan(), calendar: settings.calendar, projectStart: settings.projectStart });
    }
    if (!run(cmd)) return;
    if (base.length) S.importBaseline = { name: String(parsed.name || 'MS Project').slice(0, 80), rows: base.filter(b => ids.has(b.ref)).map(b => [ids.get(b.ref), b.start, b.finish, b.duration, b.cost]) };
    toast('Imported ' + count + ' tasks. Review them, then Save to create the Jira issues.');
  } catch (e) { toast(e.message, 'error'); }
}

/**
 * Who each person in the file is: one row per name with the project's people to choose from, prefilled from this project's earlier
 * choices and same names. Returns the outline with people mapped (names left unmatched stay placeholders), or null when cancelled.
 */
async function matchPeople(parsed) {
  const people = allPeople().sort((a, b) => a.name.localeCompare(b.name)), guess = autoMap(parsed.people, people, S.importPeople);
  const choices = [['', 'Leave unmatched (fill in later)'], ...people.map(p => [p.id, p.name + (S.resources.some(r => r.id === p.id) ? (p.generic ? ' · placeholder' : '') : '')])];
  const c = await dialog('Match people', '<p>Who is each person in the file? The list is this Jira project\'s people' + (S.resources.length ? ' and the resource directory' : '') + '. Unmatched names stay on their tasks until you replace them (Edit selected… → Replace person).</p>' +
    (S.people.length ? '' : '<p class="muted">Jira did not list the project\'s people; you need the Browse users and groups permission.</p>') +
    '<table class="list" id="matchPeople">' + parsed.people.map((n, i) => '<tr><td>' + esc(n) + '</td><td><select data-i="' + i + '" aria-label="' + esc(n) + '">' + options(choices, guess[n] ?? '') + '</select></td></tr>').join('') + '</table>',
    [['cancel', 'Cancel'], ['ok', 'Continue', true]]);
  if (c !== 'ok') return null;
  const map = Object.fromEntries([...document.querySelectorAll('#matchPeople select')].map(s => [parsed.people[Number(s.dataset.i)], s.value || null]));
  S.importPeople = { ...S.importPeople, ...map };
  call('saveImportPeople', { map }).catch(e => console.warn('saveImportPeople', e)); // a convenience for next time; the import goes on
  return mapPeople(parsed, map);
}

/** "Edit selected…": people, duration, start, mode, progress and place of every picked task at once, as one undoable edit. */
async function editSelected() {
  const ids = chart.selectedAll().filter(id => task(id) && !task(id).external);
  if (!ids.length) return toast('Select tasks first: Ctrl/Cmd-click adds a row, Shift-click a range.');
  const used = [...new Set(plan().tasks.flatMap(t => (t.assignments ?? []).map(a => a.resource)))], everyone = allPeople();
  const named = list => list.map(id => [id, resName(id)]).sort((a, b) => a[1].localeCompare(b[1]));
  const anyone = named([...new Set([...everyone.map(p => p.id), ...used])]), parents = plan().tasks.filter(t => !t.external && !ids.includes(t.id) && !t.milestone);
  const c = await dialog('Edit ' + ids.length + (ids.length === 1 ? ' selected task' : ' selected tasks'), '<p class="muted">Only what you fill in changes. Summary tasks take their dates, people and progress from their subtasks; deadline, priority, place and exclusion apply to them.</p>' +
    '<fieldset><legend>People</legend>' +
    '<label>Replace person <select id="bxFrom">' + options([['', '—'], ...named(used)]) + '</select></label><label>With <select id="bxTo">' + options([['', '—'], ...anyone]) + '</select></label>' +
    '<label class="check"><input type="checkbox" id="bxAll"> in every task of the plan, not only the selected ones</label>' +
    '<label>Add person <select id="bxAdd">' + options([['', '—'], ...anyone]) + '</select></label><label>Their share (%) <input type="number" id="bxUnits" min="0" max="1000" value="100" style="width:6em"></label>' +
    '<label>Remove person <select id="bxRemove">' + options([['', '—'], ...named(used)]) + '</select></label></fieldset>' +
    '<fieldset><legend>Schedule</legend>' +
    '<label>Duration (days) <input type="number" id="bxDur" min="0" step="0.5" style="width:6em"></label>' +
    '<label>Start no earlier than <input type="date" id="bxSnet"></label><label class="check"><input type="checkbox" id="bxSnetClear"> Clear "start no earlier than"</label>' +
    '<label>Mode <select id="bxMode">' + options([['', '—'], ['auto', 'Automatic'], ['manual', 'Manual']]) + '</select></label>' +
    '<label>% complete <input type="number" id="bxPct" min="0" max="100" style="width:5em"></label>' +
    '<label>Deadline <input type="date" id="bxDeadline"></label><label class="check"><input type="checkbox" id="bxDeadlineClear"> Clear the deadline</label>' +
    '<label>Priority (0–1000) <input type="number" id="bxPrio" min="0" max="1000" style="width:6em"></label>' +
    '<label class="check"><input type="checkbox" id="bxLink"> Link the selected tasks in order (each finishes before the next starts)</label></fieldset>' +
    '<fieldset><legend>Place</legend><label>Move under <select id="bxParent">' + options([['', '—'], ['top', '(top level)'], ...parents.map(t => [t.id, (t.key ? t.key + ' ' : '') + t.name])]) + '</select></label>' +
    '<label class="check"><input type="checkbox" id="bxExclude"> Take out of the plan, with their subtasks (Jira issues are kept; unsaved new tasks are deleted)</label></fieldset>',
    [['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (c !== 'ok') return;
  const v = id => $(id).value, num = id => (v(id) === '' ? undefined : Number(v(id)));
  const people = {};
  if (v('bxFrom') && v('bxTo')) people.replace = { from: v('bxFrom'), to: v('bxTo'), all: $('bxAll').checked };
  if (v('bxAdd')) people.add = { resource: v('bxAdd'), units: Math.max(0, Math.min(1000, num('bxUnits') ?? 100)) };
  if (v('bxRemove')) people.remove = v('bxRemove');
  const edit = { ...(Object.keys(people).length ? { people } : {}), ...(num('bxDur') !== undefined ? { duration: Math.round(num('bxDur') * per()) } : {}),
    ...($('bxSnetClear').checked ? { snet: null } : v('bxSnet') ? { snet: v('bxSnet') } : {}), ...(v('bxMode') ? { mode: v('bxMode') } : {}),
    ...(num('bxPct') !== undefined ? { progress: num('bxPct') } : {}), ...(v('bxParent') ? { parent: v('bxParent') === 'top' ? null : v('bxParent') } : {}),
    ...($('bxDeadlineClear').checked ? { deadline: null } : v('bxDeadline') ? { deadline: v('bxDeadline') } : {}), ...(num('bxPrio') !== undefined ? { priority: Math.round(num('bxPrio')) } : {}),
    ...($('bxLink').checked ? { link: true } : {}), ...($('bxExclude').checked ? { exclude: true } : {}) };
  const { cmd, count } = bulkCommand(plan(), ids, edit, S.result);
  if (!count) return toast('Nothing to change for the selected tasks.');
  if (run(cmd)) toast(count + ' tasks changed. Undo takes it back in one step.');
}

/**
 * Which existing issue each task of the file is: one row per task, prefilled where the key or an unambiguous name says so.
 * Returns the outline of the confirmed tasks (keyed), or null when cancelled.
 */
async function reviewImportedIssues(parsed) {
  const existing = plan().tasks.filter(t => t.key && !t.external), names = new Map(existing.map(t => [t.key, t.name])), pending = plan().tasks.filter(t => t.id.startsWith('new:')).length;
  let keys = suggestedIssueKeys(parsed, plan()), error = '';
  for (;;) {
    const rows = parsed.tasks.map((t, i) => '<tr><td style="padding-left:' + (t.level - 1) + 'em">' + esc(t.name) + '</td><td><input id="matchIssue' + i + '" list="jiraIssueKeys" value="' + esc(keys[i]) + '" placeholder="Jira key, NEW, or blank" aria-label="Jira issue for ' + esc(t.name) + '" style="width:9em"></td><td class="muted" id="matchName' + i + '"></td></tr>').join('');
    const shown = dialog('Update existing issues', '<p>Confirm the Jira issue of each task, or change it. Type <b>NEW</b> to add a task the plan does not have yet. Blank rows are skipped, and so are the tasks under them.</p>' +
      (pending ? '<p class="warn">The plan already has ' + pending + ' unsaved new tasks. Saving creates them too: check they are not the same tasks.</p>' : '') +
      (error ? '<p class="warn">' + esc(error) + '</p>' : '') +
      '<datalist id="jiraIssueKeys"><option value="NEW">Add as a new task</option>' + existing.map(t => '<option value="' + esc(t.key) + '">' + esc(t.name) + '</option>').join('') + '</datalist>' +
      '<table class="list">' + rows + '</table>', [['cancel', 'Cancel'], ['ok', 'Review changes', true]]);
    parsed.tasks.forEach((_, i) => {
      const input = $('matchIssue' + i), show = () => { const k = input.value.trim().toUpperCase(); $('matchName' + i).textContent = k === 'NEW' ? 'new task' : k ? names.get(k) ?? 'not in this plan' : 'skipped'; };
      input.addEventListener('input', show); show();
    });
    if ((await shown) !== 'ok') return null;
    keys = parsed.tasks.map((_, i) => $('matchIssue' + i).value);
    try { return reviewedUpdate(parsed, plan(), keys); } catch (e) { error = e.message; }
  }
}

/** An MS Project file whose tasks are this plan's issues (confirmed, or keyed by an export): update those issues. */
async function updateFromFile(parsed) {
  const u = updateCommand(parsed, plan()), list = items => '<ul>' + items.slice(0, 50).map(s => '<li>' + esc(s) + '</li>').join('') + (items.length > 50 ? '<li>…and ' + (items.length - 50) + ' more</li>' : '') + '</ul>';
  const skipped = [...parsed.skipped, ...u.notes], { links: l } = u;
  if (!u.cmd.cmds.length) return dialog('Update from MS Project', '<p>Nothing to change: the plan already matches the file.</p>' + (skipped.length ? '<p>Left out of the file, and why:</p>' + list(skipped) : ''));
  const c = await dialog('Update from MS Project',
    '<p>The confirmed tasks update their Jira issues.</p><ul>' +
    '<li><b>' + u.updated + '</b> tasks changed, ' + u.unchanged + ' unchanged' + (u.moved ? ', <b>' + u.moved + '</b> moved in the outline' : '') + '</li>' +
    (u.added ? '<li><b>' + u.added + '</b> new tasks (marked NEW)</li>' : '') +
    '<li>Dependencies: ' + l.added + ' added, ' + l.changed + ' changed, ' + l.removed + ' removed</li></ul>' +
    (u.missing.length ? '<p><b>' + u.missing.length + '</b> tasks in the plan are not in the file. They are left as they are:</p>' + list(u.missing) : '') +
    (skipped.length ? '<p>Not imported, and why:</p>' + list(skipped) : '') +
    '<p class="muted">You can undo this, and nothing reaches Jira until you save.</p>',
    [['cancel', 'Cancel'], ['ok', 'Update the plan', true]]);
  if (c !== 'ok' || !run(u.cmd)) return;
  const base = parsed.baseline ?? [], name = String(parsed.name || 'MS Project').slice(0, 80);
  if (base.length && !S.baselines.some(b => b.name === name)) S.importBaseline = { name, rows: base.filter(b => u.ids.has(b.ref)).map(b => [u.ids.get(b.ref), b.start, b.finish, b.duration, b.cost]) };
  toast('Plan updated from the file. Review it, then Save to write the changes to Jira.');
}

/** % complete as planned on a status date, for every open task or only those the filter shows. */
async function updateProgress() {
  const filtered = $('filterText').value.trim() || $('quick').value || $('person').value;
  const c = await dialog('Update progress', '<p>Tasks planned to finish by the date get 100%; tasks under way get the share of their planned time up to it. Progress is only raised, never lowered, and tasks done in Jira are left alone.</p>' +
    '<label>Up to and including <input type="date" id="asOf" value="' + today() + '"></label>' +
    (filtered ? '<label class="check"><input type="checkbox" id="onlyShown" checked> Only the tasks the filter shows</label>' : ''),
    [['cancel', 'Cancel'], ['ok', 'Update progress', true]]);
  if (c !== 'ok') return;
  const asOf = $('asOf').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return toast('Choose a date.', 'error');
  const { cmd, count } = progressCommand(plan(), S.result, asOf, $('onlyShown')?.checked ? visibleSet() : null);
  if (!count) return toast('Every task is already at or ahead of its planned progress.');
  if (run(cmd)) toast('Progress raised on ' + count + ' tasks. Undo if needed; Save writes it to Jira.');
}

async function chooseColumns() {
  const c = await dialog('Columns', '<div style="columns:2">' + COLUMNS.map(col => '<label class="check"><input type="checkbox" name="col" value="' + col.name + '"' + (S.view.columns.includes(col.name) ? ' checked' : '') + (col.name === 'text' ? ' disabled' : '') + '> ' + esc(col.label) + '</label>').join('') + '</div>' +
    '<h3>Formula columns</h3><p class="muted">For example <code>IF(slack &lt; 2, "tight", "ok")</code> or <code>ROUND(spent / estimate * 100)</code>. Fields: name, key, status, assignee, duration, start, finish, slack, critical, progress, priority, estimate, spent, work, budget, deadline, milestone, done.</p>' +
    S.view.formulas.map((f, i) => '<label class="check"><input type="checkbox" name="keepf" value="' + i + '" checked> ' + esc(f.name) + ': <code>' + esc(f.expr) + '</code></label>').join('') +
    '<label>New column name <input id="fName"></label><label>Formula <input id="fExpr"></label>', [['cancel', 'Cancel'], ['ok', 'Apply', true]]);
  if (c !== 'ok') return;
  const keep = [...document.querySelectorAll('#dialog input[name=keepf]')].filter(x => x.checked).map(x => S.view.formulas[Number(x.value)]);
  const name = $('fName').value.trim(), expr = $('fExpr').value.trim();
  if (name || expr) {
    try { compile(expr); } catch (e) { return toast(e.message, 'error'); }
    if (!/^[\w ]{1,30}$/.test(name)) return toast('Name the formula column (letters, digits, spaces).', 'error');
    keep.push({ name, expr });
  }
  S.view.columns = COLUMNS.map(x => x.name).filter(n => n === 'text' || document.querySelector('#dialog input[value="' + n + '"]').checked);
  S.view.formulas = keep;
  saveView();
  refresh();
}
const saveView = () => call('saveView', { view: S.view }).catch(e => toast(e.message, 'error'));

// ---------------------------------------------------------------- copy and paste

/** A task and everything under it, as an outline (the importers' format), keeping durations, links and planning details. */
function subtreeOutline(id) {
  const rows = S.result.rows, i = rows.findIndex(o => o.task.id === id);
  if (i < 0) return null;
  const depth = rows[i].depth, picked = [rows[i]];
  for (let j = i + 1; j < rows.length && rows[j].depth > depth; j++) picked.push(rows[j]);
  const ids = new Set(picked.map(o => o.task.id));
  return {
    tasks: picked.map(o => ({ ...o.task, ref: o.task.id, level: o.depth - depth + 1 })),
    links: plan().links.filter(l => ids.has(l.from) && ids.has(l.to)).map(({ from, to, type, lag }) => ({ from, to, type, lag }))
  };
}
/** Where pasted tasks go: right below the selected task, at its level. */
function placeAfter(sel) {
  if (!sel) return null;
  const sibs = siblings(sel.parent), j = sibs.findIndex(t => t.id === sel.id);
  return { parent: sel.parent ?? null, from: sel.order ?? 0, to: sibs[j + 1]?.order ?? (sel.order ?? 0) + 1 };
}
const editingText = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || chart.isEditing() || $('dialog').open || S.tab !== 'gantt';
addEventListener('copy', e => {
  const sel = chart.selected();
  if (editingText() || !sel || !task(sel) || task(sel).external) return;
  const out = subtreeOutline(sel), ids = new Set(out.tasks.map(t => t.id));
  // Rows go to the clipboard as a sheet (paste into Excel); the planner keeps the full copy to paste back.
  const table = tableOf(plan(), S.result), keep = table.filter((r, i) => i === 0 || ids.has(S.result.rows.filter(o => !o.task.external)[i - 1]?.task.id));
  const text = keep.map(r => r.map(c => String(c).replace(/[\t\n]/g, ' ')).join('\t')).join('\n');
  S.clip = { text, outline: out };
  e.clipboardData.setData('text/plain', text);
  e.preventDefault();
  toast('Copied ' + out.tasks.length + ' task' + (out.tasks.length > 1 ? 's' : '') + '. Paste below another task, or into Excel.');
});
addEventListener('paste', e => {
  if (editingText()) return;
  const text = e.clipboardData.getData('text/plain');
  if (!text.trim()) return;
  e.preventDefault();
  try {
    let parsed;
    if (S.clip && text === S.clip.text) parsed = S.clip.outline;
    else {
      // Rows from Excel or another sheet: with a header row (Name, Duration (days), Start…) or plain name / duration / start columns.
      const rows = parseRecords(text.includes('\t') ? text : text.replace(/\r?\n/g, '\n'));
      const header = rows[0]?.some(c => /^name$/i.test(String(c).trim())) ? rows : [['Name', 'Duration (days)', 'Start'], ...rows];
      parsed = parseTable(header, per());
      // Like new tasks, pasted ones without a date or link start today at the earliest, not at a project start in the past.
      const linked = new Set(parsed.links.map(l => l.to));
      if (today() > plan().projectStart) for (const t of parsed.tasks) if (!t.snet && !t.start && !linked.has(t.ref)) t.snet = today();
    }
    const { cmd, count } = importCommand(parsed, plan(), placeAfter(task(chart.selected())));
    run(cmd);
    toast('Pasted ' + count + ' task' + (count > 1 ? 's' : '') + '. They become Jira issues when you save.');
  } catch (err) { toast(err.message, 'error'); }
});

// ---------------------------------------------------------------- wiring

$('save').onclick = save;
$('undo').onclick = () => { S.hist.undo(); refresh(); };
$('redo').onclick = () => { S.hist.redo(); refresh(); };
$('addTask').onclick = () => addTask(false);
$('addMilestone').onclick = () => addTask(true);
$('addRecurring').onclick = addRecurring;
$('indent').onclick = indent;
$('outdent').onclick = outdent;
$('moveUp').onclick = () => moveBy(-1);
$('moveDown').onclick = () => moveBy(1);
$('remove').onclick = removeSelected;
$('details').onclick = () => openDrawer();
$('editSelected').onclick = editSelected;
$('zoom').onchange = e => { S.view.zoom = e.target.value; chart.setZoom(S.view.zoom); saveView(); };
$('today').onclick = () => chart.showToday();
$('critical').onchange = refresh;
$('baseline').onchange = e => showBaseline(e.target.value).catch(err => toast(err.message, 'error'));
$('saveBaseline').onclick = saveBaseline;
$('deleteBaseline').onclick = deleteBaseline;
$('columns').onclick = chooseColumns;
for (const b of document.querySelectorAll('[data-import]')) b.onclick = () => importFrom(b.dataset.import);
for (const b of document.querySelectorAll('[data-export]')) b.onclick = () => exportAs(b.dataset.export);

addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || chart.isEditing() || $('dialog').open;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); save(); return; }
  if (typing || !S.hist) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? S.hist.redo() : S.hist.undo(); refresh(); }
  else if (mod && k === 'y') { e.preventDefault(); S.hist.redo(); refresh(); }
  else if (e.altKey && e.shiftKey && e.key.startsWith('Arrow')) { e.preventDefault(); ({ ArrowRight: indent, ArrowLeft: outdent, ArrowUp: () => moveBy(-1), ArrowDown: () => moveBy(1) })[e.key](); }
  else if (e.key === 'Insert') addTask(false);
  else if (e.key === 'Delete' && chart.selected()) removeSelected();
});
$('portfolioLink').onclick = async () => {
  if (S.pending && changeCount(S.pending) && (await dialog('Unsaved changes', '<p>Your changes to this plan are not saved to Jira yet. Leave anyway?</p>', [['cancel', 'Stay'], ['ok', 'Leave', true]])) !== 'ok') return;
  const bookings = S.roles?.manageResources && S.bookings.some(b => b.status === 'requested');
  openPage('pm-planner-portfolio', undefined, bookings ? { tab: 'resources' } : {}).catch(e => toast(e.message, 'error'));
};
addEventListener('beforeunload', e => { if (S.pending && changeCount(S.pending)) e.preventDefault(); });

load().catch(e => { setNotice(e.message, 'error'); $('gantt').innerHTML = ''; });

import { describe, it, expect } from 'vitest';
import { createModel, normalize, applyLogOp, slotCounts, dateStatus, UserError } from '../src/shared/model.js';
import { estimate, percentile } from '../src/shared/estimate.js';
import { sampleSettings, sampleState, liveSettings, GENERAL } from '../src/shared/defaults.js';
import { mapIssues, mergeTasks, matchType, historyFromIssues, projectOf, issueFields, workTypeOf, assignWorkType, issueFactors } from '../src/shared/jira-map.js';
import { validateSettings, validateManagers } from '../src/shared/validate.js';
import { createService, pickDay } from '../src/service.js';
import { capacity, monthsFrom, pastMonths, health, slotKinds } from '../src/shared/capacity.js';
import { emptyState } from '../src/shared/model.js';

const TODAY = '2026-11-26';
const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), claim: async k => !m.has(k) && !!m.set(k, 1), m }; };

describe('scheduler', () => {
  it('gives each task one queue lane and explains what is keeping upcoming work from starting', () => {
    const settings = sampleSettings();
    settings.projects[0].back = null;
    const model = createModel(settings, '2026-11-30');
    const state = emptyState(settings), task = (id, rank, rest = {}) => ({ id, name: id, p: 0, s: 0, type: 0, rank, work: 1, buffer: 0, ready: 0, deps: [], ...rest });
    const prep = task('Prepare upgrade', 0), install = task('Install upgrade', 1, { deps: [prep.id] });
    const fix = task('Check sensors', 2), waiting = task('Wait for access', 3, { wait: { who: 0, reason: 'Access requested' } });
    const done = task('Review scope', 4, { actual: 1 });
    state.tasks = [prep, install, fix, waiting, done];
    const schedule = model.schedule(state);
    expect(state.tasks.map(t => model.queueLane(state, schedule, t))).toEqual(['ready', 'upcoming', 'ready', 'waiting', 'done']);
    expect(model.startConstraint(state, schedule, install)).toMatchObject({ kind: 'dependency', task: prep, text: expect.stringContaining('Prepare upgrade') });
    const started = model.applyOp(state, { kind: 'start', taskId: prep.id }, { person: 0 }).next;
    const updated = model.schedule(started);
    expect(model.queueLane(started, updated, started.tasks[0])).toBe('running');
    expect(model.queueLane(started, updated, fix)).toBe('ready');
    expect(() => model.applyOp(started, { kind: 'start', taskId: install.id }, { person: 0 })).toThrow(/cannot start yet/);
    const parallel = model.applyOp(started, { kind: 'start', taskId: fix.id }, { person: 0 });
    expect(parallel.next.tasks.filter(t => t.started).map(t => t.id)).toEqual([prep.id, fix.id]);
    expect(parallel.slots.get(prep.id).who).toBe(parallel.slots.get(fix.id).who);
    expect(parallel.slots.get(prep.id).at).not.toContain(parallel.slots.get(fix.id).at[0]);
  });
  it('lets unstarted work wait without recording work or inventing a blocker, then returns it to its calculated lane', () => {
    const settings = sampleSettings(), model = createModel(settings, TODAY);
    const state = sampleState(settings), task = state.tasks.find(t => t.id === 'b12');
    const slots = model.schedule(state);
    expect(model.queueLane(state, slots, task)).toBe('upcoming');
    const paused = model.makeDraft(state, slots, { kind: 'pause', taskId: task.id });
    const waiting = paused.next.tasks.find(t => t.id === task.id);
    expect(waiting).toEqual({ ...task, wait: { who: slots.get(task.id).who, reason: 'Reason to be added', shared: false } });
    expect(model.queueLane(paused.next, paused.slots, waiting)).toBe('waiting');
    const updated = model.makeDraft(paused.next, paused.slots, { kind: 'pause', taskId: task.id, reason: 'Customer approval', shareReason: true });
    expect(updated.next.tasks.find(t => t.id === task.id)).toEqual({ ...waiting, wait: { ...waiting.wait, reason: 'Customer approval', shared: true } });
    const resumed = model.makeDraft(updated.next, updated.slots, { kind: 'resume', taskId: task.id, resumeDay: model.now });
    expect(model.queueLane(resumed.next, resumed.slots, resumed.next.tasks.find(t => t.id === task.id))).toBe('upcoming');
  });
  it('plans the demo portfolio in 4h slots', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const plan = M.schedule(state);
    expect(plan.get('a2')).toMatchObject({ who: 2, start: 0 });
    expect(Number.isFinite(plan.get('a3').start)).toBe(false); // waiting
    for (const t of state.tasks) {
      const x = plan.get(t.id);
      if (!Number.isFinite(x.start)) continue; // waiting, or after a waiting task
      // The planned slots are the remaining work, all on working time, inside the task's span.
      expect(x.at).toHaveLength(M.remaining(t));
      expect(x.at.every(s => !M.off(x.who, s) && s >= x.start && s < x.end)).toBe(true);
    }
  });

  it('never plans unstarted work before today', () => {
    const settings = sampleSettings(), M = createModel(settings, '2026-12-09'), state = sampleState(settings);
    const plan = M.schedule(state), now = 7 * M.spd; // Wed 9 Dec is workday 7
    for (const t of state.tasks) if (!t.started && Number.isFinite(plan.get(t.id).start)) expect(plan.get(t.id).start).toBeGreaterThanOrEqual(now);
  });

  it('keeps an earlier fixed booking when starting another task and reschedules overlapping active forecasts', () => {
    const settings = sampleSettings();
    settings.projects[0].back = null;
    const model = createModel(settings, '2026-11-30');
    const state = emptyState(settings);
    const task = (id, rank) => ({ id, name: id, p: 0, s: 0, type: 0, rank, work: 1, buffer: 0, ready: 0, deps: [] });
    state.tasks = [task('meeting', 0), task('check', 1)];
    state.fixed = [{ taskId: 'meeting', start: model.now, preferred: 0 }];
    const initiallyBooked = model.schedule(state).get('meeting');
    const check = model.applyOp(state, { kind: 'start', taskId: 'check' }, { person: 0 });
    expect(check.slots.get('meeting')).toEqual(initiallyBooked);
    const both = model.applyOp(check.next, { kind: 'start', taskId: 'meeting' }, { person: 0 });
    const grown = model.makeDraft(both.next, both.slots, { kind: 'revise', taskId: 'meeting', hours: 2 * model.slotH });
    expect(grown.slots.get('check').start).toBeGreaterThanOrEqual(grown.slots.get('meeting').end);
    expect(grown.next.tasks.find(t => t.id === 'check').started).toEqual(check.next.tasks[1].started);
  });

  it('keeps work with a future availability or agreed date in Upcoming', () => {
    const settings = sampleSettings(), model = createModel(settings, '2026-11-30');
    const state = emptyState(settings);
    const task = (id, ready) => ({ id, name: id, p: 0, s: 0, type: 0, rank: ready, work: 1, buffer: 0, ready, deps: [] });
    state.tasks = [task('available later', model.now + model.spd), task('agreed later', model.now)];
    state.fixed = [{ taskId: 'agreed later', start: model.now + 2 * model.spd, preferred: 0 }];
    const plan = model.schedule(state);
    expect(state.tasks.map(t => model.queueLane(state, plan, t))).toEqual(['upcoming', 'upcoming']);
    expect(state.tasks.map(t => model.startConstraint(state, plan, t)?.kind)).toEqual(['date', 'fixed']);
    for (const t of state.tasks) expect(() => model.applyOp(state, { kind: 'start', taskId: t.id }, { person: 0 })).toThrow(/cannot start yet/);
  });

  it('moves a task before or after another in the priority order', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const order = s => s.tasks.slice().sort((a, b) => a.rank - b.rank).map(t => t.id), ids = order(state), [first, second] = ids, last = ids.at(-1);
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'rank', taskId: last, to: first } }, { person: 0 });
    expect(order(next).slice(0, 2)).toEqual([last, first]);
    expect(next.tasks.map(t => t.rank).sort((a, b) => a - b)).toEqual(ids.map((_, i) => i)); // renumbered, whole numbers
    expect(order(M.applyOp(next, { kind: 'draft', v: { kind: 'rank', taskId: last, to: second, after: true } }, { person: 0 }).next).slice(0, 3)).toEqual([first, second, last]);
    expect(() => M.makeDraft(state, M.schedule(state), { kind: 'rank', taskId: first, to: first })).toThrow(/another task/);
    // A move that changes no dates says why: b12 waits for a12.
    expect(M.makeDraft(state, M.schedule(state), { kind: 'rank', taskId: 'b12', to: first }).summary).toMatch(/Its dates stay: it waits for Verify data feed to finish/);
    expect(M.makeDraft(state, M.schedule(state), { kind: 'rank', taskId: 'a12', to: first }).summary).not.toMatch(/dates stay/);
  });

  it('applies a previewed change and records finished work as history', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'finish', taskId: 'a2', hours: 12 } }, { person: 2 });
    expect(next.tasks.find(t => t.id === 'a2').actual).toBe(3);
    expect(next.completed.at(-1)).toMatchObject({ type: 2, p: 2, s: 2, hours: 12 });
  });

  it('keeps loading when a fixed start\'s prerequisite slips past it, and refuses changes that cause it', () => {
    const settings = sampleSettings();
    settings.general.planStart = '2026-11-23';
    const M = createModel(settings, '2026-11-23'), s = M.projects[0].systems[0];
    const state = normalize({ ...sampleState(settings), leave: [], privateTime: [], leaveRequests: [], fixed: [{ taskId: 'B', start: 4 }], tasks: [
      { id: 'A', p: 0, s, type: 0, name: 'A', work: 2, buffer: 0, rank: 1, deps: [], ready: 0 },
      { id: 'B', p: 0, s, type: 0, name: 'B', work: 2, buffer: 0, rank: 2, deps: ['A'], ready: 0 }] }, settings);
    expect(M.schedule(state).get('B').late).toBeUndefined();
    expect(() => M.applyOp(state, { kind: 'draft', v: { kind: 'estimate', taskId: 'A', hours: 40, buffer: 0 } }, { person: 0 })).toThrow(/after its fixed start/);
    const later = createModel(settings, '2026-11-26'); // A never started; days passed
    expect(later.schedule(state).get('B')).toMatchObject({ start: 4, late: true });
    const { next } = later.applyOp(state, { kind: 'draft', v: { kind: 'timing', taskId: 'B' } }, { person: 0 });
    expect(next.fixed).toEqual([]);
  });

  it('rescales positions when the slot size changes', () => {
    const settings = sampleSettings(), state = sampleState(settings);
    settings.general.slotHours = 2;
    const n = normalize(state, settings);
    expect(n.leave[0]).toEqual({ who: 4, start: 12, len: 8 });
    expect(n.tasks.find(t => t.id === 'a0').work).toBe(state.tasks.find(t => t.id === 'a0').work * 2);
    expect(() => createModel(settings, TODAY).schedule(n)).not.toThrow();
  });
});

describe('estimator', () => {
  const base = () => {
    const s = sampleSettings();
    s.types[1] = { ...s.types[1], baseHours: 12, bufferHours: 4 };
    s.projects[1] = { ...s.projects[1], sizes: { 1: 'L' }, factors: ['vpn'] };
    return s;
  };
  it('uses type default × size × complexity without history', () => {
    const e = estimate(base(), { type: 1, p: 1, s: 1 }, [], TODAY);
    expect(e.hours).toBeCloseTo(21.6);
    expect(Math.ceil(e.hours / 4) * 4).toBe(24);
    expect(e.source).toContain('Large system');
  });
  it('prefers the most specific history and normalises by multiplier', () => {
    const s = base(), h = (p, hours, mult) => ({ type: 1, p, s: 1, hours, mult, at: '2026-06-01' });
    const other = [h(5, 10, 1), h(6, 10, 1), h(7, 10, 1)];
    expect(estimate(s, { type: 1, p: 1, s: 1 }, other, TODAY).hours).toBeCloseTo(10 * 1.8); // same system, scaled to L×VPN
    const own = [h(1, 30, 1.8), h(1, 36, 1.8), h(1, 45, 1.8)];
    const e = estimate(s, { type: 1, p: 1, s: 1 }, [...other, ...own], TODAY);
    expect(e.source).toContain('same project and system');
    expect(e.hours).toBeCloseTo(percentile([30, 36, 45], 70));
  });
  it('ignores history outside the window and can use Jira estimates', () => {
    const s = base();
    const old = [1, 2, 3].map(() => ({ type: 1, p: 1, s: 1, hours: 99, mult: 1, at: '2024-01-01' }));
    expect(estimate(s, { type: 1, p: 1, s: 1 }, old, TODAY).source).toMatch(/^Type default/);
    s.types[1].source = 'jira-estimate';
    expect(estimate(s, { type: 1, p: 1, s: 1, originalEstimateSec: 7200 }, [], TODAY)).toMatchObject({ hours: 2, source: 'Jira original estimate' });
  });
});

describe('jira mapping', () => {
  const live = () => {
    const s = liveSettings(sampleSettings());
    s.people = [{ name: 'Ana Silva', role: '', access: 'team', skills: [1, 2], accountId: 'acc-ana', pmProjects: [], archived: false }];
    s.projects = [{ name: 'Pilot', jiraKey: 'PIL', jql: '', due: '', lead: 0, back: null, sizes: {}, factors: [], archived: false }];
    return s;
  };
  const issue = (id, fields) => ({ p: 0, issue: { id, key: 'PIL-' + id, fields: { summary: 'Issue ' + id, issuetype: { name: 'Task' }, labels: [], components: [], ...fields } } });

  it('splits a shared Jira project into planning projects by component', () => {
    const s = live(), p = (name, components) => ({ ...s.projects[0], name, jiraKey: 'SUP', components });
    s.projects = [p('Acme', 'Acme, Acme portal'), p('Beacon', 'beacon'), p('Other support', ''), { ...p('Old', 'Old'), archived: true }, { ...s.projects[0] }];
    const at = (key, ...names) => projectOf(s, { project: { key }, components: names.map(name => ({ name })) });
    expect([at('SUP', 'Acme portal'), at('SUP', 'Beacon'), at('SUP', 'Old'), at('SUP'), at('PIL', 'Acme'), at('XYZ')]).toEqual([0, 1, 2, 2, 4, undefined]);
    s.projects.splice(2, 1);
    expect(at('SUP', 'Gamma')).toBeUndefined(); // nobody takes the rest
    expect(() => validateSettings({ ...s, projects: [p('A', ''), p('B', '')] })).toThrow(/SUP is connected to several/);
    expect(validateSettings({ ...s, projects: [p('A', 'acme'), p('B', '')] }).projects.map(x => x.components)).toEqual(['acme', '']);
  });

  it('splits a shared Jira project by a field such as a Project select field', () => {
    const s = live(), p = (name, components, splitField = 'customfield_10050') => ({ ...s.projects[0], name, jiraKey: 'OPS', components, splitField });
    s.projects = [p('Acme', 'Acme'), p('Beacon', 'Beacon, Beacon EU'), p('By component', 'Gamma', ''), p('Rest', '')];
    const at = f => projectOf(s, { project: { key: 'OPS' }, ...f });
    expect([
      at({ customfield_10050: { value: 'Acme' } }), // single select
      at({ customfield_10050: [{ value: 'x' }, { value: 'beacon eu' }] }), // multi-select, any case
      at({ customfield_10050: { value: 'Clients', child: { value: 'Acme' } } }), // cascading select
      at({ customfield_10050: 'Beacon' }), // text
      at({ components: [{ name: 'Gamma' }], customfield_10050: { value: 'Other' } }),
      at({})
    ]).toEqual([0, 1, 0, 1, 2, 3]);
    expect(issueFields(s)).toContain('customfield_10050');
    expect(() => validateSettings({ ...s, projects: [p('A', 'a', 'summary')] })).toThrow(/choose a Jira field/);
  });

  it('reads a split field only on its work type; other work types take the rest', () => {
    const s = live(), f = 'customfield_10050', p = (name, components, splitType = '') => ({ ...s.projects[0], name, jiraKey: 'OPS', components, splitField: f, splitType });
    s.projects = [p('Acme', 'Acme', 'Work order'), p('Rest', '')];
    const at = (type, value) => projectOf(s, { project: { key: 'OPS' }, issuetype: { name: type }, [f]: { value } });
    expect([at('Work order', 'Acme'), at('work order', 'Other'), at('Task', 'Acme')]).toEqual([0, 1, 1]);
    s.projects.pop();
    expect(at('Task', 'Acme')).toBeUndefined(); // needs mapping
    expect(validateSettings({ ...s, projects: [p('A', 'Acme', 'Work order')] }).projects[0].splitType).toBe('Work order');
    expect(() => validateSettings({ ...s, projects: [p('A', '', 'Work order')] })).toThrow(/choose the values it takes/);
  });

  it('switches complexity factors on by label or by a value of a Jira field', () => {
    const s = live(), f = 'customfield_10070';
    s.factors = [{ id: 'prod', name: 'Production', multiplier: 2, label: '', field: f, fieldValues: 'Alpha, Gamma' }, { id: 'vpn', name: 'VPN', multiplier: 1.2, label: 'vpn', field: '', fieldValues: '' }];
    expect([issueFactors(s, { [f]: { value: 'alpha' } }), issueFactors(s, { [f]: { value: 'Beta' }, labels: ['VPN'] }), issueFactors(s, {})]).toEqual([['prod'], ['vpn'], []]);
    expect(issueFields(s)).toContain(f);
    const { tasks } = mapIssues([issue('1', { components: [{ name: 'Integration' }], [f]: { value: 'Alpha' } }), issue('2', { components: [{ name: 'Integration' }], [f]: { value: 'Beta' } })], s, [], TODAY);
    expect(tasks.map(t => t.factors)).toEqual([['prod'], []]);
    expect(tasks[0].work).toBe(tasks[1].work * 2);
    expect(validateSettings(s).factors[0]).toMatchObject({ field: f, fieldValues: 'Alpha, Gamma' });
    expect(() => validateSettings({ ...s, factors: [{ ...s.factors[0], field: 'summary' }] })).toThrow(/choose a Jira field/);
  });

  it('tells task types apart by a Jira field, and leaves out ignored work types', () => {
    const s = live(), f = 'customfield_10060';
    const base = { ...s.types[1], components: '' };
    s.types = [{ ...base, name: 'Installation', issueTypes: 'Task', field: f, fieldValues: 'Installation, Setup' }, { ...base, name: 'Other task', issueTypes: 'Task' }];
    expect([
      matchType({ issuetype: { name: 'Task' }, [f]: { value: 'setup' } }, s.types),
      matchType({ issuetype: { name: 'Task' }, [f]: { value: 'Service' } }, s.types),
      matchType({ issuetype: { name: 'Task' } }, s.types),
      matchType({ issuetype: { name: 'Bug' }, [f]: { value: 'Installation' } }, s.types)
    ]).toEqual([0, 1, 1, -1]);
    expect(issueFields(s)).toContain(f);
    s.general.ignoredWorkTypes = 'Installer';
    const { tasks, unmapped } = mapIssues([issue('1', { issuetype: { name: 'Installer' } }), issue('2', { issuetype: { name: 'Task' }, components: [{ name: 'Integration' }], [f]: { value: 'Installation' } })], s, [], TODAY);
    expect(tasks.map(t => [t.id, t.type])).toEqual([['jira-2', 0]]);
    expect(unmapped).toEqual([]); // the installer record is not "Needs mapping" noise
    // History types finished issues as planning does: the fallback type, and ignored work types left out.
    const done = (id, name) => issue(id, { issuetype: { name }, timespent: 3600, resolutiondate: '2026-11-01T10:00:00.000+0000' });
    expect(historyFromIssues([done('3', 'Installer'), done('4', 'Bug')], { ...s, types: [...s.types, live().types.at(-1)] }).map(h => [h.id, h.type])).toEqual([['jira-4', 2]]);
    expect(() => validateSettings({ ...s, types: [{ ...s.types[0], field: 'summary' }] })).toThrow(/choose a Jira field/);
  });

  it('plans each Jira work type as one task type', () => {
    const types = [{ name: 'Fix', issueTypes: 'Bug, Incident' }, { name: 'Build', issueTypes: 'Story' }, { name: 'Old', issueTypes: 'Task', archived: true }];
    expect(['bug', 'Story', 'Task', 'Epic'].map(n => workTypeOf(types, n))).toEqual([0, 1, -1, -1]);
    const moved = assignWorkType(types, 'incident', 1);
    expect(moved.map(t => t.issueTypes)).toEqual(['Bug', 'Story, incident', 'Task']);
    expect(matchType({ issuetype: { name: 'Incident' } }, moved)).toBe(1);
    expect(assignWorkType(moved, 'Bug', -1)[0].issueTypes).toBe(''); // not planned
  });

  it('matches types, systems and blockers, and reports what it cannot plan', () => {
    const s = live();
    expect(matchType({ issuetype: { name: 'Bug' } }, s.types)).toBe(-1);
    const { tasks, unmapped } = mapIssues([
      issue('1', { components: [{ name: 'Integration' }], assignee: { accountId: 'acc-ana' } }),
      issue('2', { components: [{ name: 'Data' }], issuelinks: [{ type: { name: 'Blocks' }, inwardIssue: { id: '1' } }] }),
      issue('3', { issuetype: { name: 'Bug' } }),
      issue('4', { components: [{ name: 'Controls' }] })
    ], s, [], TODAY);
    // The Bug matches no rule and is planned as the first type without rules; nobody has the Controls skill, so the lead takes PIL-4.
    const custom = s.types.findIndex(t => t.name === 'Custom activity');
    expect(tasks.map(t => [t.id, t.s, t.deps, t.prefer, t.type === custom])).toEqual([['jira-1', 1, [], 0, false], ['jira-2', 2, ['jira-1'], undefined, false], ['jira-3', 0, [], undefined, true], ['jira-4', 0, [], undefined, false]]);
    expect(unmapped).toEqual([]);
    const plan = createModel(s, TODAY).schedule({ ...emptyState(s), tasks: tasks.map((t, rank) => ({ ...t, rank })) });
    expect(plan.get('jira-4').who).toBe(0);
    // Needs mapping is left for issues with no type at all, and projects with no lead or backup.
    s.types[custom].issueTypes = 'Story';
    s.projects.push({ ...s.projects[0], name: 'Empty', lead: null });
    const left = mapIssues([issue('3', { issuetype: { name: 'Bug' } }), { ...issue('5', { components: [{ name: 'Integration' }] }), p: 1 }], s, [], TODAY).unmapped;
    expect(left.map(u => [u.key, u.reason])).toEqual([['PIL-3', 'No task type matches work type “Bug”.'], ['PIL-5', 'Empty has no lead or backup.']]);
  });

  it('reads the asked date (Jira due date) and the Team date; final when they match', () => {
    const s = live();
    s.general.teamDateField = 'customfield_10050';
    expect(issueFields(s)).toEqual(expect.arrayContaining(['duedate', 'customfield_10050']));
    const [a, b, c] = mapIssues([
      issue('1', { components: [{ name: 'Integration' }], duedate: '2026-12-04' }),
      issue('2', { components: [{ name: 'Integration' }], duedate: '2026-12-04', customfield_10050: '2026-12-09' }),
      issue('3', { components: [{ name: 'Integration' }], duedate: '2026-12-04', customfield_10050: '2026-12-04' })
    ], s, [], TODAY).tasks;
    expect([a, b, c].map(dateStatus)).toEqual(['asked', 'open', 'final']);
    expect(dateStatus({})).toBe(null);
    const M = createModel(s, TODAY), day = d => M.cal.dayIndex(d) * M.spd;
    expect(M.missesFinal(c, { end: day('2026-12-04') + M.spd })).toBe(false); // finishes on the day
    expect(M.missesFinal(c, { end: day('2026-12-07') + 1 })).toBe(true);
    expect(M.missesFinal(b, { end: day('2026-12-30') })).toBe(false); // not final: nothing to miss
  });

  it('shows the demo fully configured, and starts live mode without its fictional Jira setup', () => {
    const demo = sampleSettings(), live = liveSettings(demo);
    expect(validateSettings(demo).sources.map(x => x.name)).toEqual(['Bugzilla', 'Jira Server', 'JFrog']);
    expect(demo.projects[0].jiraKey).toBe('ATL');
    expect(live.general).toMatchObject({ internalIssue: '', absenceToJira: false, absenceIssues: {}, teamDateField: '', memberLeave: 'off' });
    expect(live.sources).toBeUndefined();
  });

  it('marks tasks copied from other tools by their label', () => {
    const s = live();
    s.sources = [{ name: 'Bugzilla', label: 'from-bugzilla', issue: 'INT-9', every: 15 }];
    const [a, b] = mapIssues([issue('1', { components: [{ name: 'Integration' }], labels: ['From-Bugzilla'] }), issue('2', { components: [{ name: 'Integration' }] })], s, [], TODAY).tasks;
    expect([a.src, b.src]).toEqual(['Bugzilla', undefined]);
    expect(validateSettings({ ...s, sources: [{ name: 'Bugzilla', label: 'From-Bugzilla', issue: 'int-9', every: 15 }] }).sources).toEqual([{ name: 'Bugzilla', label: 'from-bugzilla', issue: 'INT-9', every: 15 }]);
    expect(() => validateSettings({ ...s, sources: [{ name: 'X', label: 'has space', issue: '', every: 15 }] })).toThrow(/Label of tool 1/);
  });

  it('keeps Delivery Hub Teams progress across refreshes', () => {
    const s = live(), M = createModel(s, TODAY);
    const first = mapIssues([issue('1', { components: [{ name: 'Integration' }] })], s, [], TODAY).tasks;
    let state = mergeTasks(normalize({ tasks: [] }, s), first);
    state = M.applyOp(state, { kind: 'start', taskId: 'jira-1' }, { person: 0 }).next;
    const again = mergeTasks(state, mapIssues([issue('1', { summary: 'Renamed', components: [{ name: 'Integration' }] })], s, [], TODAY).tasks);
    expect(again.tasks[0]).toMatchObject({ name: 'Renamed', started: { who: 0 } });
    expect(mergeTasks(again, []).tasks[0].gone).toBe(true); // left the filter with work recorded
  });
});

describe('service', () => {
  const liveStore = () => {
    const settings = liveSettings(sampleSettings());
    settings.general.planStart = '2026-11-23'; // the week of TODAY; liveSettings starts on the real current Monday
    settings.people = [
      { name: 'Ana Silva', role: '', access: 'member', skills: [1], accountId: 'ana', pmProjects: [], archived: false },
      { name: 'Max Lead', role: '', access: 'team', skills: [1], accountId: 'max', pmProjects: [], archived: false },
      { name: 'Pia PM', role: '', access: 'pm', skills: [], accountId: 'pia', pmProjects: [0], archived: false }
    ];
    settings.projects = [0, 1].map(i => ({ name: 'P' + i, jiraKey: '', jql: '', due: '', lead: 0, back: 1, sizes: {}, factors: [], archived: false }));
    const plan = { rev: 3, unit: { slotHours: 4, workdayHours: 8 }, tasks: [0, 1].map(i => ({ id: 't' + i, p: i, s: 1, type: 1, name: 'Secret ' + i, work: 2, buffer: 1, rank: i, after: null, ready: 0 })), leave: [], fixed: [], notes: { 1: 'internal' }, logs: [], completed: [], unmapped: [], ops: [],
      privateTime: [{ id: 'pt', who: 0, start: 10, len: 1, name: 'Dentist' }] };
    return memStore({ settings, plan });
  };
  const ctx = (accountId, admin = false) => ({ accountId, isAdmin: async () => admin });

  it('takes the project manager to the exact Jira plan task and falls back safely when the plan is disabled', async () => {
    const store = liveStore(), plan = await store.get('plan');
    plan.tasks[0] = { ...plan.tasks[0], id: 'jira-100', key: 'PA-1' };
    await store.set('plan', plan);
    let enabled = true, browse = true;
    const path = '/jira/software/projects/PA/apps/projects-app/test-env';
    const jira = { projectPlanPage: async () => ({ enabled, path }), canBrowse: async ids => new Set(browse ? ids : []) };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.handle('projectPlanLink', ctx('pia'), { taskId: 'jira-100' })).toEqual({ path: path + '?task=PA-1' });
    enabled = false;
    expect(await svc.handle('projectPlanLink', ctx('pia'), { taskId: 'jira-100' })).toEqual({ path: '/browse/PA-1' });
    browse = false;
    expect((await svc.handle('projectPlanLink', ctx('pia'), { taskId: 'jira-100' })).error).toMatch(/does not let you open/);
  });

  it('checks whether the selected date field is editable on a Jira issue without writing to it', async () => {
    const store = liveStore(), settings = await store.get('settings');
    settings.projects[0].jiraKey = 'PA';
    await store.set('settings', settings);
    const field = 'customfield_10050';
    let editable = true;
    const jira = {
      fields: async () => [{ id: field, name: 'Team date', custom: true, schema: { type: 'date' } }],
      search: async ({ jql }) => { expect(jql).toContain('project = "PA"'); return { issues: [{ key: 'PA-7' }] }; },
      issueEditFields: async key => { expect(key).toBe('PA-7'); return editable ? { [field]: {} } : {}; }
    };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.handle('checkTeamDateField', ctx('max'), { project: 'PA', field })).toEqual({ issue: 'PA-7' });
    editable = false;
    expect((await svc.handle('checkTeamDateField', ctx('max'), { project: 'PA', field })).error).toMatch(/unavailable for editing on PA-7/);
  });

  it('enforces roles on changes', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    const urgent = { kind: 'draft', baseRev: 3, v: { kind: 'urgent', p: 0, s: 1, type: 1, name: 'X', hours: 8, buffer: 0, start: 0 } };
    expect((await svc.handle('apply', ctx('ana'), { op: urgent })).error).toMatch(/team manager/);
    expect((await svc.handle('apply', ctx('pia'), { op: { kind: 'note', p: 1, text: 'hi' } })).error).toMatch(/own projects/);
    const pmTask = { kind: 'draft', baseRev: 3, v: { kind: 'queued', p: 1, s: 1, type: 1, name: 'PM task', hours: 8, buffer: 0, start: 0, prefer: 1 } };
    expect((await svc.handle('apply', ctx('pia'), { op: pmTask })).error).toMatch(/own projects/); // project 1 is not Pia's
    const added = await svc.handle('apply', ctx('pia'), { op: { ...pmTask, v: { ...pmTask.v, p: 0 } } });
    expect(added.state.tasks.find(t => t.name === 'PM task')).toMatchObject({ p: 0, prefer: 1 });
    expect((await svc.handle('apply', ctx('stranger'), { op: urgent })).error).toMatch(/not on the planning team/);
    const ok = await svc.handle('apply', ctx('max'), { op: { ...urgent, baseRev: 4 }, opId: 'op-1' });
    expect(ok.state.tasks).toHaveLength(4);
    const replay = await svc.handle('apply', ctx('max'), { op: { ...urgent, baseRev: 4 }, opId: 'op-1' });
    expect(replay.state.tasks).toHaveLength(4); // retried request applied once
    expect((await svc.handle('apply', ctx('max'), { op: urgent })).code).toBe('stale');
  });

  it('only sends a PM what they may see', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    const ws = await svc.handle('getWorkspace', ctx('pia'), {});
    expect(ws.state.tasks.map(t => t.name)).toEqual(['Secret 0', 'Other team work']);
    expect(ws.state.privateTime[0].name).toBe('Private time');
    expect(ws.state.notes).toEqual({});
    const member = await svc.handle('getWorkspace', ctx('ana'), {});
    expect(member.state.privateTime[0].name).toBe('Dentist');
  });

  it('validates settings and keeps lists append-only', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    expect((await svc.handle('saveSettings', ctx('ana'), { settings: {} })).error).toMatch(/administrators/);
    const s = (await store.get('settings'));
    expect((await svc.handle('saveSettings', ctx('max', true), { settings: { ...s, general: { ...s.general, slotHours: 3 } } })).error).toMatch(/multiple/);
    expect((await svc.handle('saveSettings', ctx('max', true), { settings: { ...s, people: s.people.slice(1) } })).error).toMatch(/Archive/);
    const saved = await svc.handle('saveSettings', ctx('max', true), { settings: { ...s, general: { ...s.general, slotHours: 2 }, evil: 1 } });
    expect(saved.settings.general.slotHours).toBe(2);
    expect(saved.settings.evil).toBeUndefined();
    expect(() => validateSettings({ ...s, general: { ...s.general, planStart: '2026-12-01' } })).toThrow(/Monday/);
    expect(() => validateSettings({ ...s, people: s.people.map((p, i) => (i ? p : { ...p, hoursPerDay: 6 })) })).toThrow(/Ana Silva: hours per day must be a multiple/); // 4h slots
    // Plan positions count from the planning start: a live team keeps it, the demo may move it.
    expect((await svc.handle('saveSettings', ctx('max', true), { settings: { ...s, general: { ...s.general, planStart: '2026-11-30' } } })).error).toMatch(/cannot be changed/);
    expect(validateSettings({ ...s, demo: true, general: { ...s.general, planStart: '2026-11-30' } }, { ...s, demo: true }).general.planStart).toBe('2026-11-30');
    // Projects without a Jira key are never read, so their JQL would be ignored.
    expect(() => validateSettings({ ...s, projects: s.projects.map((p, i) => (i ? p : { ...p, jql: 'project = HR' })) })).toThrow(/P0: enter the Jira project key too/);
  });

  it('keeps the plan unchanged when any Jira page fails', async () => {
    const store = liveStore(), s = await store.get('settings');
    s.projects[0].jiraKey = 'PA';
    await store.set('settings', s);
    let calls = 0;
    const jira = { search: async () => { if (calls++) throw new Error('HTTP 500'); return { issues: [{ id: '1', key: 'PA-1', fields: { project: { key: 'PA' }, issuetype: { name: 'Task' }, components: [{ name: 'Integration' }] } }], nextPageToken: 'next', isLast: false }; } };
    await createService({ store, jira: null, today: () => TODAY }).handle('getWorkspace', ctx('max'), {}); // stores the plan in today's format first
    const before = await store.get('plan');
    expect((await createService({ store, jira, today: () => TODAY }).handle('refresh', ctx('max'), {})).error).toBeTruthy();
    expect(await store.get('plan')).toEqual(before);
  });

  it('lets members change only their own assignments and hides other tasks from them', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    // t0 is planned for Ana (lead), t1 for Max (Ana is busy).
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'draft', baseRev: 3, v: { kind: 'estimate', taskId: 't1', hours: 4, buffer: 0 } } })).error).toMatch(/own assignments/);
    const ws = await svc.handle('getWorkspace', ctx('ana'), {});
    expect(ws.state.tasks.map(t => t.name)).toEqual(['Secret 0', 'Team work']);
  });

  it('hides issues a PM cannot browse in Jira', async () => {
    const store = liveStore(), plan = await store.get('plan');
    plan.tasks[0] = { ...plan.tasks[0], id: 'jira-100', key: 'PA-1', priority: 'Critical', created: TODAY, troubleshooting: true };
    await store.set('plan', plan);
    const jira = { canBrowse: async ids => (expect(ids).toEqual(['100']), new Set()) };
    const ws = await createService({ store, jira, today: () => TODAY }).handle('getWorkspace', ctx('pia'), {});
    expect(ws.state.tasks[0]).toMatchObject({ name: 'Restricted issue', key: undefined, priority: undefined, created: undefined, troubleshooting: undefined });
  });

  it('stores time entries by month, outside the plan, once per entry id', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const op = { kind: 'log', entry: { id: 'entry-0001', task: 't0', date: '2026-11-27', minutes: 90 } };
    await svc.handle('apply', ctx('ana'), { op });
    const ws = await svc.handle('apply', ctx('ana'), { op }); // retried request
    expect((await store.get('logs:2026-11')).map(e => e.id)).toEqual(['entry-0001']);
    expect((await store.get('plan')).rev).toBe(4); // only the first entry of a new month touches the plan (to remember the month)
    expect(ws.state.logs).toHaveLength(1);
    const month = { from: '2026-11-01', to: '2026-11-30' }; // the period on screen stays while the entry is in it
    expect([(await svc.handle('apply', ctx('ana'), { op, range: month })).range, (await svc.handle('apply', ctx('ana'), { op, range: { from: '2026-10-01', to: '2026-10-31' } })).range]).toEqual([month, { from: '2026-11-23', to: '2026-11-29' }]);
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'log', entry: { ...op.entry, minutes: 5 } } })).error).toMatch(/your own/);
    await svc.handle('apply', ctx('ana'), { op: { kind: 'log', entry: { ...op.entry, date: '2026-12-01', prevDate: '2026-11-27' } } });
    expect(await store.get('logs:2026-11')).toEqual([]);
    expect((await store.get('logs:2026-12')).map(e => e.date)).toEqual(['2026-12-01']);
  });

  it('does not count a task finished in Delivery Hub Teams twice when importing Jira history', async () => {
    const store = liveStore(), s = await store.get('settings'), plan = await store.get('plan');
    s.projects[0].jiraKey = 'PA';
    plan.completed = [{ id: 'jira-100', type: 1, p: 0, s: 1, hours: 8, mult: 1, at: '2026-10-01', source: 'relay' }];
    await store.set('settings', s); await store.set('plan', plan);
    const done = id => ({ id, key: 'PA-' + id, fields: { project: { key: 'PA' }, issuetype: { name: 'Task' }, components: [{ name: 'Integration' }], timespent: 7200, resolutiondate: '2026-10-02T10:00:00.000+0000' } });
    const jira = { search: async () => ({ issues: [done('100'), done('101')], isLast: true }) };
    expect(await createService({ store, jira, today: () => TODAY }).handle('importHistory', ctx('max'), {})).toEqual({ imported: 1 });
    expect((await store.get('history')).map(c => c.id)).toEqual(['jira-100', 'jira-101']);
    expect((await store.get('plan')).completed).toBeUndefined(); // moved out of the plan, which keeps its room for open work
  });

  /** Live store with project 0 on Jira key PA and task t0 = issue PA-1 (id 100). */
  const jiraStore = async () => {
    const store = liveStore(), s = await store.get('settings'), plan = await store.get('plan');
    s.projects[0].jiraKey = 'PA';
    s.people[0].accountId = 'ana';
    plan.tasks[0] = { ...plan.tasks[0], id: 'jira-100', key: 'PA-1' };
    await store.set('settings', s); await store.set('plan', plan);
    return store;
  };

  it('lets only one of two saves from the same revision through', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    await store.claim('plan-rev:4'); // another save from revision 3 got there first
    const res = await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'hi' } });
    expect(res.code).toBe('stale');
    expect((await store.get('plan')).notes[0]).toBeUndefined();
  });

  it('records who changed what, and shows it to the team manager only', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    const ws = await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'Kick-off moved' } });
    expect(ws.state.changes[0]).toMatchObject({ by: 'Max Lead', what: 'Shared project note saved.' });
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).state.changes).toEqual([]);
  });

  it('reads the timesheet from Jira work logs of team members', async () => {
    const store = await jiraStore();
    const jira = {
      search: async ({ jql }) => (expect(jql).toContain('worklogDate >= "2026-11-23"'), { issues: [{ id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'Secret 0' } }], isLast: true }),
      worklogs: async () => [
        { id: '9', author: { accountId: 'ana' }, started: '2026-11-24T09:00:00.000+0100', timeSpentSeconds: 5400, comment: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Checked logs' }] }] } },
        { id: '10', author: { accountId: 'someone-else' }, started: '2026-11-24T09:00:00.000+0100', timeSpentSeconds: 600 }
      ]
    };
    const ws = await createService({ store, jira, today: () => TODAY }).handle('getWorkspace', ctx('ana'), {});
    expect(ws.timeInJira).toBe(true);
    expect(ws.state.logs).toEqual([{ id: '9', issue: '100', who: 0, date: '2026-11-24', minutes: 90, note: 'Checked logs', task: 'jira-100', p: 0, label: 'PA-1 · Secret 0' }]);
  });

  it('writes time as Jira work logs, moving them between issues when needed', async () => {
    const store = await jiraStore(), calls = [];
    const jira = { search: async () => ({ issues: [], isLast: true }), worklogs: async () => [],
      addWorklog: async (...a) => calls.push(['add', ...a]), updateWorklog: async (...a) => calls.push(['update', ...a]), deleteWorklog: async (...a) => calls.push(['delete', ...a]) };
    const svc = createService({ store, jira, today: () => TODAY });
    await svc.handle('apply', ctx('ana'), { op: { kind: 'log', entry: { task: 'jira-100', date: '2026-11-25', minutes: 60, note: 'Done' } } });
    expect(calls[0]).toEqual(['add', 'PA-1', { timeSpentSeconds: 3600, started: '2026-11-25T12:00:00.000+0000', comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done' }] }] } }]);
    await svc.handle('apply', ctx('ana'), { op: { kind: 'log', entry: { id: '9', issue: '100', task: 'jira-100', prevTask: 'jira-100', date: '2026-11-25', minutes: 30 } } });
    expect(calls[1].slice(0, 3)).toEqual(['update', '100', '9']);
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'log', entry: { task: 't1', date: '2026-11-25', minutes: 30 } } })).error).toMatch(/Jira issues/);
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'log', entry: { task: '', date: '2026-11-25', minutes: 30 } } })).error).toMatch(/internal-work issue/);
  });

  it('keeps a moved time entry and warns when the old one cannot be removed, so a retry does not log it twice', async () => {
    const store = await jiraStore(), plan = await store.get('plan'), calls = [];
    plan.tasks[1] = { ...plan.tasks[1], p: 0, id: 'jira-101', key: 'PA-2' };
    await store.set('plan', plan);
    const jira = { search: async () => ({ issues: [], isLast: true }), worklogs: async () => [],
      addWorklog: async (...a) => calls.push(['add', ...a]), deleteWorklog: async () => { throw new UserError('Jira refused access (HTTP 403).'); } };
    const res = await createService({ store, jira, today: () => TODAY }).handle('apply', ctx('ana'), { op: { kind: 'log', entry: { id: '9', issue: '100', task: 'jira-101', prevTask: 'jira-100', date: '2026-11-25', minutes: 30 } } });
    expect(res.error).toBeUndefined();
    expect(res.warning).toBe('Logged on PA-2; the old entry on PA-1 could not be removed. Delete it in Jira.');
    expect(res.state).toBeTruthy();
    expect(calls.map(c => c.slice(0, 2))).toEqual([['add', 'PA-2']]);
  });

  it('refreshes every 5 minutes only when Jira changed, and at least hourly', async () => {
    const store = await jiraStore(), plan = await store.get('plan'), now = Date.parse('2026-11-26T10:00:00Z');
    await store.set('plan', { ...plan, refreshedAt: '2026-11-26T09:50:00Z' });
    const issue = { id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'Changed', issuetype: { name: 'Task' }, components: [{ name: 'Integration' }] } };
    let changed = false, queries = [];
    const jira = { search: async ({ jql }) => (queries.push(jql), { issues: jql.includes('updated >=') && !changed ? [] : [issue], isLast: true }) };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.autoRefresh(now)).toEqual({ skipped: true });
    expect(queries).toEqual(['project in ("PA") AND updated >= -11m']);
    changed = true;
    expect(await svc.autoRefresh(now)).toEqual({ refreshed: true });
    const later = Date.parse(await store.get('refreshed-at')) + 61 * 60000;
    changed = false;
    expect(await svc.autoRefresh(later)).toEqual({ refreshed: true }); // hourly full refresh even without changes
  });

  it('saves nothing when a refresh finds no change, so Undo and open previews keep working', async () => {
    const store = await jiraStore(), now = Date.parse('2026-11-26T10:00:00Z');
    const issue = { id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'Secret 0', issuetype: { name: 'Task' }, components: [{ name: 'Integration' }] } };
    const jira = { worklogs: async () => [], search: async ({ jql }) => ({ issues: jql.includes('worklogDate') ? [] : [issue], isLast: true }) };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.autoRefresh(now)).toEqual({ refreshed: true }); // the first refresh maps the issue
    const ws = await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'hi' } });
    const rev = (await store.get('plan')).rev;
    expect(ws.undo).toBeTruthy();
    expect(await svc.autoRefresh(now + 61 * 60000)).toEqual({ refreshed: true }); // hourly, nothing changed in Jira
    expect((await store.get('plan')).rev).toBe(rev);
    const after = await svc.handle('getWorkspace', ctx('max'), {});
    expect(after.state.refreshedAt).toBe(await store.get('refreshed-at'));
    expect(after.state.refreshedAt >= ws.state.refreshedAt).toBe(true);
    expect(after.undo).toBe(ws.undo);
    expect((await svc.handle('undo', ctx('max'), {})).error).toBeUndefined();
    expect((await svc.handle('getSettings', ctx('max'), {})).refreshedAt).toBe(after.state.refreshedAt);
  });

  it('waits an hour after a failed automatic refresh, still reads sync, and tells the team manager', async () => {
    const store = await jiraStore(), st = await store.get('settings'), now = Date.parse('2026-11-26T10:00:00Z');
    st.sources = [{ name: 'Bugzilla', label: 'from-bugzilla', issue: 'INT-9', every: 15 }];
    await store.set('settings', st);
    let full = 0, fail = true;
    const issue = { id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'Changed', issuetype: { name: 'Task' }, components: [{ name: 'Integration' }] } };
    const jira = { worklogs: async () => [], versions: async () => [], search: async b => {
      if (b.properties) return { issues: [{ key: 'INT-9', properties: { 'relay.sync': { at: '2026-11-26T09:58:00Z' } } }] };
      if (b.jql.includes('updated >=')) return { issues: [issue] }; // Jira keeps changing
      if (b.jql.includes('worklogDate')) return { issues: [], isLast: true };
      full++;
      if (fail) throw new UserError('Jira request failed (HTTP 400).');
      return { issues: [issue], isLast: true };
    } };
    const svc = createService({ store, jira, today: () => TODAY });
    for (const m of [0, 5, 10]) expect(await svc.autoRefresh(now + m * 60000)).toEqual({ skipped: true });
    expect(full).toBe(1);
    expect((await store.get('sync'))[0].at).toBe('2026-11-26T09:58:00.000Z');
    expect((await svc.handle('getWorkspace', ctx('max'), {})).refreshFailed).toBe('Jira request failed (HTTP 400).');
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).refreshFailed).toBeNull();
    fail = false;
    expect(await svc.autoRefresh(now + 61 * 60000)).toEqual({ refreshed: true });
    expect((await svc.handle('getWorkspace', ctx('max'), {})).refreshFailed).toBeNull();
  });

  it('plans each issue of a shared Jira project under its component\'s planning project', async () => {
    const store = liveStore(), s = await store.get('settings');
    Object.assign(s.projects[0], { jiraKey: 'SUP', components: 'Acme' });
    Object.assign(s.projects[1], { jiraKey: 'SUP', components: 'Beacon' });
    await store.set('settings', s);
    const issue = (id, comp) => ({ id, key: 'SUP-' + id, fields: { project: { key: 'SUP' }, summary: 'S' + id, issuetype: { name: 'Task' }, components: [{ name: 'Integration' }, ...(comp ? [{ name: comp }] : [])] } });
    const jira = { search: async () => ({ issues: [issue('1', 'Acme'), issue('2', 'Beacon'), issue('3', 'Gamma')], isLast: true }), worklogs: async () => [] };
    expect((await createService({ store, jira, today: () => TODAY }).handle('refresh', ctx('max'), {})).error).toBeUndefined();
    const plan = await store.get('plan');
    expect(['jira-1', 'jira-2'].map(id => plan.tasks.find(t => t.id === id).p)).toEqual([0, 1]);
    expect(plan.unmapped).toEqual([expect.objectContaining({ key: 'SUP-3', reason: expect.stringMatching(/Integration, Gamma/) })]);
  });

  it('refreshes from Jira in live mode only', async () => {
    expect(await createService({ store: memStore(), jira: {}, today: () => TODAY }).autoRefresh()).toEqual({ skipped: true }); // demo
    const store = await jiraStore();
    const jira = { search: async () => ({ issues: [{ id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'Renamed', issuetype: { name: 'Task' }, components: [{ name: 'Integration' }] } }], isLast: true }) };
    expect(await createService({ store, jira, today: () => TODAY }).autoRefresh()).toEqual({ refreshed: true });
    const plan = await store.get('plan');
    expect(plan.tasks.find(t => t.id === 'jira-100').name).toBe('Renamed');
    expect(plan.changes.some(c => c.by === 'Automatic refresh')).toBe(false); // the change log keeps people's changes
  });

  it('removes the personal data of someone who left', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    expect((await svc.handle('forgetPerson', ctx('ana'), { index: 0 })).error).toMatch(/administrators/);
    const res = await svc.handle('forgetPerson', ctx('max'), { index: 0 }); // the team manager handles leavers too
    expect(res.settings.people[0]).toMatchObject({ name: 'Former member 1', accountId: null, archived: true });
    expect((await store.get('plan')).privateTime).toEqual([]);
    expect(await store.get('plan-undo')).toEqual({});
  });

  it('removes a leaver\'s change entries, and sends work only they covered back to mapping', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const ws = await svc.handle('getWorkspace', ctx('max'), {});
    await svc.handle('apply', ctx('max'), { op: { kind: 'draft', baseRev: ws.state.rev, v: { kind: 'leave', who: 0, start: 20, len: 2, reason: 'Sick leave' } } });
    const s = await store.get('settings');
    s.projects[1].back = null; // Ana alone covers project 1
    await store.set('settings', s);
    expect((await svc.handle('forgetPerson', ctx('max'), { index: 0 })).error).toBeUndefined();
    const plan = await store.get('plan');
    expect(plan.changes.map(c => c.what).join()).not.toMatch(/Ana|Sick/);
    expect(plan.tasks.map(t => t.id)).toEqual(['t0']);
    expect(plan.unmapped.map(u => u.summary)).toContain('Secret 1');
    expect((await svc.handle('getWorkspace', ctx('max'), {})).error).toBeUndefined();
  });

  it('lets only Jira admins change what Delivery Hub Teams reads from Jira', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const s = (await svc.handle('getSettings', ctx('max'), {})).settings;
    const hr = { ...s, projects: s.projects.map((p, i) => (i ? p : { ...p, jiraKey: 'HR', jql: 'project = HR' })) };
    expect((await svc.handle('saveSettings', ctx('max'), { settings: hr })).error).toMatch(/Only Jira administrators/);
    expect((await svc.handle('saveSettings', ctx('max'), { settings: { ...s, general: { ...s.general, loadProjects: 'HR' } } })).error).toMatch(/Only Jira administrators/);
    expect((await svc.handle('saveSettings', ctx('max', true), { settings: hr })).settings.projects[0].jql).toBe('project = HR');
    const bad = { ...s, people: s.people.map((p, i) => (i ? p : { ...p, accountId: 'x") OR project = HR OR assignee in ("y' })) };
    expect((await svc.handle('saveSettings', ctx('max', true), { settings: bad })).error).toMatch(/Jira account is not valid/);
  });

  it('leaves settings unchanged when another save wins, and refuses a plan too large to store', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const s = (await svc.handle('getSettings', ctx('max'), {})).settings, before = await store.get('settings');
    await store.claim('plan-rev:4');
    expect((await svc.handle('saveSettings', ctx('max'), { settings: { ...s, general: { ...s.general, slotHours: 2 } } })).code).toBe('stale');
    expect(await store.get('settings')).toEqual(before);
    const big = await store.get('plan');
    big.notes = { 0: 'x'.repeat(240 * 1024) };
    await store.set('plan', big);
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 1, text: 'hi' } })).error).toMatch(/too large/);
  });

  it('keeps estimation history in its own key, and undoing a finish takes its record back', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    let ws = await svc.handle('apply', ctx('max'), { op: { kind: 'start', taskId: 't0' } });
    ws = await svc.handle('apply', ctx('max'), { op: { kind: 'draft', baseRev: ws.state.rev, v: { kind: 'finish', taskId: 't0', hours: 8 } } });
    expect((await store.get('history')).map(c => c.id)).toEqual(['t0']);
    expect((await store.get('plan-undo')).plan.completed).toBeUndefined();
    await svc.handle('undo', ctx('max'), {});
    expect(await store.get('history')).toEqual([]);
    expect((await svc.handle('getSettings', ctx('max'), {})).completed).toEqual([]);
  });

  it('lets members manage their own time off only when the setting allows it', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const leave = (baseRev, v) => ({ op: { kind: 'draft', baseRev, v: { kind: 'leave', who: 0, start: 0, days: 2, ...v } } });
    expect((await svc.handle('apply', ctx('ana'), leave(3))).error).toMatch(/team manager/); // off by default
    await store.set('settings', { ...(await store.get('settings')), general: { ...(await store.get('settings')).general, memberLeave: true } });
    expect((await svc.handle('apply', ctx('ana'), leave(3, { who: 1 }))).error).toMatch(/own time off/);
    expect((await svc.handle('apply', ctx('ana'), leave(3))).state.leave).toEqual([{ who: 0, start: 0, len: 4 }]);
    expect((await svc.handle('apply', ctx('ana'), leave(4, { from: 0, start: 4, days: 1 }))).state.leave).toEqual([{ who: 0, start: 4, len: 2 }]); // rescheduled, not added
    expect((await svc.handle('apply', ctx('ana'), leave(5, { from: 0 }))).error).toMatch(/no longer exists/);
    expect((await svc.handle('apply', ctx('pia'), { op: { kind: 'releaseLeave', who: 0, start: 4 } })).error).toBeTruthy();
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'releaseLeave', who: 0, start: 4 } })).state.leave).toEqual([]);
  });

  const setGeneral = async (store, g) => { const s = await store.get('settings'); await store.set('settings', { ...s, general: { ...s.general, ...g } }); };

  it('lets members request time off for the team manager to approve or decline', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const ask = v => ({ op: { kind: 'requestLeave', v: { kind: 'leave', who: 0, start: 0, len: 1, reason: 'Sick leave', ...v } } });
    expect((await svc.handle('apply', ctx('ana'), ask())).error).toMatch(/team manager/); // mode is off
    await setGeneral(store, { memberLeave: 'request' });
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'draft', baseRev: 3, v: { kind: 'leave', who: 0, start: 0, len: 1 } } })).error).toMatch(/team manager/); // no direct change
    expect((await svc.handle('apply', ctx('ana'), ask({ who: 1 }))).error).toMatch(/own time off/);
    const sent = await svc.handle('apply', ctx('ana'), ask());
    expect(sent.state.leave).toEqual([]);
    const [req] = sent.state.leaveRequests;
    expect(req).toMatchObject({ who: 0, start: 0, len: 1, reason: 'Sick leave', from: null });
    expect((await svc.handle('getWorkspace', ctx('pia'), {})).state.leaveRequests).toEqual([]);
    expect((await svc.handle('apply', ctx('ana'), { op: { kind: 'approveRequest', id: req.id } })).error).toMatch(/team manager/);
    const ok = await svc.handle('apply', ctx('max'), { op: { kind: 'approveRequest', id: req.id } });
    expect(ok.state.leave).toEqual([{ who: 0, start: 0, len: 1, reason: 'Sick leave' }]); // half a day: one 4h slot
    expect(ok.state.leaveRequests).toEqual([]);
    // The reason is for the team manager and the person only.
    expect((await svc.handle('getWorkspace', ctx('pia'), {})).state.leave[0].reason).toBe('');
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).state.leave[0].reason).toBe('Sick leave');
    // Move, declined; removal, cancelled by the member; removal, approved.
    const move = (await svc.handle('apply', ctx('ana'), ask({ from: 0, start: 4 }))).state.leaveRequests[0];
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'declineRequest', id: move.id } })).state.leave).toHaveLength(1);
    const drop = (await svc.handle('apply', ctx('ana'), { op: { kind: 'requestLeave', v: { who: 0, from: 0, remove: true } } })).state.leaveRequests[0];
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'cancelRequest', id: drop.id } })).state.leaveRequests).toEqual([]);
    const again = (await svc.handle('apply', ctx('ana'), { op: { kind: 'requestLeave', v: { who: 0, from: 0, remove: true } } })).state.leaveRequests[0];
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'approveRequest', id: again.id } })).state.leave).toEqual([]);
    expect((await svc.handle('apply', ctx('max'), { op: { kind: 'approveRequest', id: again.id } })).error).toMatch(/already handled/);
  });

  it('undoes only the most recent change, for the team manager', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'First' } });
    const ws = await svc.handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'Second' } });
    expect(ws.undo).toBe('Shared project note saved.');
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).undo).toBeNull();
    expect((await svc.handle('undo', ctx('ana'), {})).error).toMatch(/team manager/);
    const back = await svc.handle('undo', ctx('max'), {});
    expect(back.state.notes[0]).toBe('First');
    expect(back.state.changes[0].what).toBe('Undid: Shared project note saved.');
    expect(back.undo).toBeNull();
    expect((await svc.handle('undo', ctx('max'), {})).code).toBe('stale'); // one step only
  });

  it('repeats private time weekly and releases the later weeks together', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'private', who: 0, start: 20, hours: 4, name: 'Support duty', repeat: 4 } }, { person: 0 });
    const series = next.privateTime.filter(b => b.name === 'Support duty');
    expect(series.map(b => b.start)).toEqual([20, 30, 40, 50]);
    const after = M.applyOp(next, { kind: 'releasePrivate', id: series[2].id, later: true }, { person: 0 }).next;
    expect(after.privateTime.filter(b => b.name === 'Support duty').map(b => b.start)).toEqual([20, 30]);
  });

  it('caps open time-off requests and private time per person, so one member cannot fill the plan', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), empty = () => ({ ...sampleState(settings), leave: [], privateTime: [], leaveRequests: [] });
    let state = empty();
    const ask = start => M.applyOp(state, { kind: 'requestLeave', v: { who: 0, start, len: 1 } }, { person: 0 }).next;
    for (let k = 0; k < 20; k++) state = ask(k);
    expect(() => ask(20)).toThrow(/20 open time-off requests/);
    expect(M.applyOp(state, { kind: 'requestLeave', v: { who: 1, start: 0, len: 1 } }, { person: 1 }).next.leaveRequests).toHaveLength(21); // others still can
    const block = (s, start, repeat = 26) => M.applyOp(s, { kind: 'draft', v: { kind: 'private', who: 0, start, hours: 4, name: 'Focus', repeat } }, { person: 0 }).next;
    let p = empty();
    const at = k => (k % 10) + Math.floor(k / 10) * 26 * M.weekSlots; // 26 weekly blocks each, none overlapping
    for (let k = 0; k < 19; k++) p = block(p, at(k));
    expect(() => block(p, at(19))).toThrow(/500 private blocks/);
    expect(() => block(empty(), 100000, 1)).toThrow(/within two years/);
  });

  it('moves a dragged task to the chosen person and day, if they cover it', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings), plan = M.schedule(state);
    const t = state.tasks.find(t => t.id === 'b5'), other = M.eligible(t).find(w => w !== plan.get('b5').who), nobody = [0, 1, 2, 3, 4].find(w => !M.eligible(t).includes(w));
    const { slots } = M.makeDraft(state, plan, { kind: 'timing', taskId: 'b5', stamp: '2026-12-21', prefer: other });
    expect(slots.get('b5')).toMatchObject({ who: other, start: M.cal.dayIndex('2026-12-21') * M.spd });
    expect(() => M.makeDraft(state, plan, { kind: 'timing', taskId: 'b5', stamp: '2026-12-21', prefer: nobody })).toThrow(/does not cover/);
  });

  it('counts utilization from today on, leaving out time off and days off', () => {
    // Mon free (past), Tue time off, Wed work + buffer, Thu private + free, Fri off; 2 slots a day, today is Tue.
    const week = ['free', 'free', 'away', 'away', 'work:0', 'buffer:0', 'protected', 'free', 'off', 'off'];
    expect(slotCounts(week, 2, 4)).toEqual({ work: 2, own: 1, open: 1, soFar: 2 });
    expect(slotCounts(week, 99, 10)).toEqual({ work: 0, own: 0, open: 0, soFar: 6 }); // a past period: nothing ahead
    expect(slotCounts(week, -4, 0)).toMatchObject({ open: 3, soFar: 0 }); // a future period
  });

  it('keeps a started task through time off: same start and person, it pauses and ends later', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = { ...sampleState(settings), reserve: [] }, a2 = state.tasks.find(t => t.id === 'a2'); // reserved time is tested on its own
    expect(M.schedule(state).get('a2')).toEqual({ who: 2, start: 0, end: 8, at: [0, 1, 2, 3, 4, 5, 6, 7] });
    const leave = { kind: 'leave', who: 2, start: 2, len: 4, reason: 'Sick' };
    const urgent = { kind: 'urgent', p: a2.p, s: a2.s, type: 0, name: 'Hotfix', hours: 40, buffer: 0, start: 0 };
    const { next } = M.applyOp(state, { kind: 'scenario', list: [leave, urgent] }, {});
    // Slots 2-5 are time off and 8-9 the sample's private time, so the 8 slots run 0-1, 6-7, 10-13.
    expect(M.schedule(next).get('a2')).toEqual({ who: 2, start: 0, end: 14, at: [0, 1, 6, 7, 10, 11, 12, 13] });
    // 4 slots of work then 4 of buffer, on the slots actually planned: 6-7 are still work.
    expect(slotKinds(M, next, M.schedule(next), 2, 0, 14)).toEqual(['work:', 'work:', 'away', 'away', 'away', 'away', 'work:', 'work:', 'protected', 'protected', 'buffer:', 'buffer:', 'buffer:', 'buffer:'].map(k => (k.endsWith(':') ? k + a2.p : k)));
  });

  it('forecasts a likely finish without buffers, never after the latest', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const plan = M.schedule(state), likely = M.likelySchedule(state);
    const ends = settings.projects.map((p, i) => [M.finish(state, likely, i), M.finish(state, plan, i)]).filter(([, high]) => Number.isFinite(high));
    expect(ends.some(([low, high]) => low < high)).toBe(true);
    expect(state.tasks.find(t => t.buffer > 0)).toBeDefined(); // the plan itself is unchanged
  });

  it('applies a what-if scenario as one change, and only planning changes', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const urgent = { kind: 'urgent', p: 0, s: 0, type: 0, name: 'Hotfix', hours: 8, buffer: 0, start: 0 };
    const leave = { kind: 'leave', who: 0, start: 20, len: 4, reason: 'Vacation' };
    const { next, summary } = M.applyOp(state, { kind: 'scenario', list: [urgent, leave] }, { person: 0 });
    expect(next.tasks.filter(t => t.name === 'Hotfix')).toHaveLength(1);
    expect(next.leave.at(-1)).toMatchObject({ who: 0, start: 20, len: 4 });
    expect(summary).toMatch(/^Scenario \(2 changes\)/);
    expect(() => M.applyOp(state, { kind: 'scenario', list: [urgent, { kind: 'finish', taskId: 'a2', hours: 12 }] }, {})).toThrow(/outside a scenario/);
    expect(() => M.applyOp(state, { kind: 'scenario', list: [] }, {})).toThrow(/1 to 20/);
  });

  it('lets only the team manager apply a scenario, against the current revision', async () => {
    const svc = createService({ store: liveStore(), jira: null, today: () => TODAY });
    const op = { kind: 'scenario', baseRev: 3, list: [{ kind: 'urgent', p: 0, s: 1, type: 1, name: 'X', hours: 8, buffer: 0, start: 0 }] };
    expect((await svc.handle('apply', ctx('ana'), { op })).error).toMatch(/team manager/);
    expect((await svc.handle('apply', ctx('pia'), { op })).error).toMatch(/own projects/);
    expect((await svc.handle('apply', ctx('max'), { op: { ...op, baseRev: 2 } })).code).toBe('stale');
    const ws = await svc.handle('apply', ctx('max'), { op });
    expect(ws.state.tasks.filter(t => t.name === 'X')).toHaveLength(1);
    expect(ws.undo).toMatch(/^Scenario \(1 change\)/);
  });

  it('remembers the estimate and who finished a task, for the accuracy report', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'finish', taskId: 'a2', hours: 12 } }, { person: 2 });
    expect(next.completed.at(-1)).toMatchObject({ est: state.tasks.find(t => t.id === 'a2').work * 4, hours: 12, who: 2 });
  });

  it('moves the Jira status on start and comments on issues whose plan changed', async () => {
    const store = await jiraStore(), calls = [];
    await setGeneral(store, { startStatus: 'In Progress', notifyChanges: true });
    const plan = await store.get('plan');
    plan.tasks[1] = { ...plan.tasks[1], id: 'jira-200', key: 'PA-2' };
    await store.set('plan', plan);
    const jira = { search: async () => ({ issues: [], isLast: true }), worklogs: async () => [], status: async () => 'To Do',
      transitions: async () => [{ id: '11', name: 'Start', to: { name: 'In Progress' } }], transition: async (...a) => calls.push(['transition', ...a]), addComment: async (...a) => calls.push(['comment', ...a]) };
    const svc = createService({ store, jira, today: () => TODAY });
    await svc.handle('apply', ctx('ana'), { op: { kind: 'start', taskId: 'jira-100' } });
    expect(calls).toEqual([['transition', 'PA-1', '11']]);
    // Max goes away for a week: PA-2 (his) finishes later, and he and nobody else is mentioned.
    calls.length = 0;
    const ws = await svc.handle('apply', ctx('max'), { op: { kind: 'draft', baseRev: 4, v: { kind: 'leave', who: 1, start: 0, len: 10 } } });
    expect(ws.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    const [, key, body] = calls[0];
    expect(key).toBe('PA-2');
    expect(body.content[0].content[0]).toEqual({ type: 'mention', attrs: { id: 'max' } });
    expect(body.content[0].content.at(-1).text).toMatch(/^Team plan update: forecast finish moved from/);
    expect(JSON.stringify(body)).not.toMatch(/leave|away/i); // no private detail in Jira
  });

  it('finds the people assigned in the connected Jira projects, to add a team in one go', async () => {
    const store = await jiraStore(), seen = [];
    const user = (accountId, displayName, accountType = 'atlassian') => ({ fields: { assignee: { accountId, displayName, accountType } } });
    const jira = { search: async q => { seen.push(q.jql); return { issues: [user('zoe', 'Zoe'), user('ana', 'Ana Silva'), user('zoe', 'Zoe'), user('bot', 'Automation', 'app'), { fields: {} }], isLast: true }; } };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.handle('jiraAssignees', ctx('max'), { keys: ['PA', 'bad key'] })).toEqual({ users: [{ accountId: 'ana', name: 'Ana Silva' }, { accountId: 'zoe', name: 'Zoe' }] });
    expect(seen[0]).toMatch(/^project in \("PA"\) AND assignee is not EMPTY/);
    expect((await svc.handle('jiraAssignees', ctx('max'), { keys: [] })).error).toMatch(/Connect a Jira project/);
    expect((await svc.handle('jiraAssignees', ctx('anyone'), { keys: ['PA'] })).error).toMatch(/Only Jira administrators/);
  });

  it('shows the plan of an issue in its Jira panel', async () => {
    const store = await jiraStore(), svc = createService({ store, jira: {}, today: () => TODAY });
    expect(await svc.handle('issuePlan', { ...ctx('anyone'), issueId: '999' }, {})).toEqual({ planned: false });
    const r = await svc.handle('issuePlan', { ...ctx('anyone'), issueId: '100' }, {});
    expect(r).toMatchObject({ planned: true, status: 'Queued', owner: 'Ana Silva', project: 'P0', team: 'Team', answer: null });
    // With a Team date field, the person planned for it (or the team manager) can answer the date from the panel; others cannot.
    await setGeneral(store, { teamDateField: 'customfield_10050' });
    const panel = async who => (await svc.handle('issuePlan', { ...ctx(who), issueId: '100' }, {})).answer;
    expect(await panel('ana')).toMatchObject({ taskId: 'jira-100', asked: '', suggest: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
    expect(await panel('max')).toMatchObject({ taskId: 'jira-100' });
    expect(await panel('anyone')).toBeNull();
  });

  it('gives app managers, by Jira user or group, the rights of a Jira administrator', async () => {
    let groups = []; // the caller's Jira groups
    const store = liveStore(), svc = createService({ store, jira: { myGroups: async () => groups }, today: () => TODAY });
    const s = (await svc.handle('getSettings', ctx('max'), {})).settings;
    const hr = { ...s, projects: s.projects.map((p, i) => (i ? p : { ...p, jiraKey: 'HR', jql: 'project = HR' })) };
    // No app managers: someone on no team and a member are refused; a team manager may not make app managers.
    expect((await svc.handle('saveSettings', ctx('zoe'), { settings: hr })).error).toMatch(/administrators/);
    expect((await svc.handle('getSettings', ctx('ana'), {})).error).toMatch(/administrators/);
    const list = { users: [{ accountId: 'zoe', name: 'Zoe' }], groups: ['leads'] };
    const none = { users: [], groups: [] };
    expect((await svc.handle('saveManagers', ctx('max'), { managers: list, base: none })).error).toMatch(/administrators/);
    expect((await svc.handle('saveManagers', ctx('root', true), { managers: { users: 'zoe' }, base: none })).error).toMatch(/must be a list/);
    expect((await svc.handle('saveManagers', ctx('root', true), { managers: list, base: none })).managers).toEqual(list);
    // By account id: who is team manager, teams, and the managers list itself. What Jira reads stays with Jira admins (the app reads it with its own access).
    const demote = st => ({ ...st, people: st.people.map(p => ({ ...p, access: p.accountId === 'max' ? 'member' : p.access })) });
    expect((await svc.handle('saveSettings', ctx('zoe'), { settings: demote(hr) })).error).toMatch(/Only Jira administrators can change which Jira projects/);
    const saved = await svc.handle('saveSettings', ctx('zoe'), { settings: demote(s) });
    expect(saved).toMatchObject({ admin: true, jiraAdmin: false });
    expect(saved.settings.people.find(p => p.accountId === 'max').access).toBe('member');
    expect((await svc.handle('listTeams', ctx('zoe'), {})).managers).toEqual(list);
    expect(await svc.handle('getWorkspace', ctx('zoe'), {})).toMatchObject({ notMember: true, isAdmin: true, admin: true }); // the no-team page offers settings
    expect((await svc.handle('addTeam', ctx('zoe'), { name: 'Ops' })).teams).toHaveLength(2);
    // By group: Ana is refused until she is in the group, then edits the list herself.
    expect((await svc.handle('getSettings', ctx('ana'), {})).error).toMatch(/administrators/);
    groups = ['leads'];
    expect((await svc.handle('saveManagers', ctx('ana'), { managers: { users: [], groups: ['leads'] }, base: list })).managers.users).toEqual([]);
    expect((await svc.handle('saveSettings', ctx('ana'), { settings: s })).error).toBeUndefined();
    groups = [];
    expect((await svc.handle('saveSettings', ctx('zoe'), { settings: s })).error).toMatch(/administrators/); // removed from the list
    expect(await svc.handle('getSettings', ctx('root', true), {})).toMatchObject({ admin: true, jiraAdmin: true }); // Jira admins always keep their rights
  });

  it('refuses a change to the app managers made from an out-of-date list', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    const none = { users: [], groups: [] }, bob = { users: [{ accountId: 'bob', name: 'Bob' }], groups: [] };
    await svc.handle('saveManagers', ctx('a', true), { managers: bob, base: none });
    await svc.handle('saveManagers', ctx('b', true), { managers: none, base: bob }); // B removes Bob
    // A's page still shows Bob: adding a group from it would bring him back.
    expect((await svc.handle('saveManagers', ctx('a', true), { managers: { ...bob, groups: ['leads'] }, base: bob })).code).toBe('stale');
    expect(await store.get('managers')).toEqual(none);
  });

  it('validates app managers', () => {
    expect(validateManagers(undefined)).toEqual({ users: [], groups: [] });
    expect(validateManagers({ users: [{ accountId: 'a-1:b', name: ' Ana ' }], groups: [' leads ', 'leads'] })).toEqual({ users: [{ accountId: 'a-1:b', name: 'Ana' }], groups: ['leads'] });
    expect(() => validateManagers({ users: [{ accountId: 'x") OR 1=1', name: 'X' }] })).toThrow(/not valid/);
    expect(() => validateManagers({ users: [{ accountId: 7, name: 'X' }] })).toThrow(/not valid/);
    expect(() => validateManagers({ users: [{ accountId: 'a', name: '' }] })).toThrow(/required/);
    expect(() => validateManagers({ users: [{ accountId: 'a', name: 'A' }, { accountId: 'a', name: 'B' }] })).toThrow(/only once/);
    expect(() => validateManagers({ groups: 'leads' })).toThrow(/must be a list/);
    expect(() => validateManagers({ groups: [''] })).toThrow(/required/);
    expect(() => validateManagers({ groups: ['x'.repeat(101)] })).toThrow(/at most 100/);
    expect(() => validateManagers({ groups: Array.from({ length: 51 }, (_, i) => 'g' + i) })).toThrow(/At most 50/);
  });

  it('keeps each team in its own storage and opens the team the caller is on', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    expect((await svc.handle('addTeam', ctx('max'), { name: 'Ops' })).error).toMatch(/administrators/);
    expect((await svc.handle('addTeam', ctx('max', true), { name: 'Ops' })).teams).toEqual([{ id: 't0', name: 'Team' }, { id: 't1', name: 'Ops' }]);
    // The new team starts on demo data, so everyone can open it; live team 0 comes first for its members.
    const ws = await svc.handle('getWorkspace', ctx('ana'), {});
    expect(ws).toMatchObject({ team: 't0', teams: [{ id: 't0', name: 'Team' }, { id: 't1', name: 'Ops' }] });
    const ops = await svc.handle('getWorkspace', ctx('ana'), { team: 't1' });
    expect(ops.me.demo).toBe(true);
    await svc.handle('apply', ctx('x'), { team: 't1', op: { kind: 'note', p: 0, text: 'Ops note' } });
    expect((await store.get('t1:plan')).notes[0]).toBe('Ops note');
    expect((await store.get('plan')).notes).toEqual({ 1: 'internal' }); // team 0 untouched
    expect((await svc.handle('getWorkspace', ctx('ana'), { team: 't9' })).team).toBe('t0');
    expect((await svc.handle('apply', ctx('ana'), { team: 't9', op: { kind: 'note' } })).error).toMatch(/no longer exists/);
  });

  it('records time off taken as work logs on the time-off issues, when switched on', async () => {
    const store = await jiraStore(), calls = [], jql = [];
    const jira = { search: async (b) => (jql.push(b.jql), { issues: [{ id: '500', key: 'ABS-2', fields: { project: { key: 'ABS' }, summary: 'Sick leave' } }], isLast: true }),
      worklogs: async () => [{ id: '7', author: { accountId: 'ana' }, started: '2026-11-24T12:00:00.000+0000', timeSpentSeconds: 4 * 3600 }],
      addWorklog: async (...a) => calls.push(a) };
    const svc = createService({ store, jira, today: () => TODAY });
    const off = reason => ({ op: { kind: 'log', entry: { task: 'absence:' + reason, date: '2026-11-25', minutes: 480 } } });
    expect((await svc.handle('apply', ctx('ana'), off('Vacation'))).error).toMatch(/issues for time off/); // switched off
    await setGeneral(store, { absenceToJira: true, absenceIssues: { none: 'ABS-1', 'Sick leave': 'ABS-2' } });
    await svc.handle('apply', ctx('ana'), off('Sick leave'));
    await svc.handle('apply', ctx('ana'), off('Vacation')); // no issue of its own: goes on the first
    expect(calls.map(c => c[0])).toEqual(['ABS-2', 'ABS-1']);
    const ws = await svc.handle('getWorkspace', ctx('ana'), {});
    expect(jql.at(-1)).toContain('key in ("ABS-1","ABS-2")');
    expect(ws.state.logs[0]).toMatchObject({ absence: 'Sick leave', p: null, task: null, label: 'Time off · Sick leave', minutes: 240 });
    expect(() => validateSettings({ ...(sampleSettings()), general: { ...GENERAL, absenceIssues: { none: 'not a key' } } })).toThrow(/Time off issue/);
  });

  it('keeps demo time off entries apart from internal work', () => {
    const tasks = [];
    const [entry] = applyLogOp([], { kind: 'log', entry: { id: 'entry-0002', task: 'absence:Vacation', date: '2026-11-25', minutes: 480 } }, { person: 0 }, tasks);
    expect(entry).toMatchObject({ absence: 'Vacation', task: null, p: null });
    expect(() => applyLogOp([], { kind: 'log', entry: { id: 'entry-0003', task: 'absence:Party', date: '2026-11-25', minutes: 60 } }, { person: 0 }, tasks)).toThrow(/kind of time off/);
  });

  it('lets the person planned for a task, or the team manager, confirm or propose its date in Jira', async () => {
    const store = await jiraStore(), updates = [], comments = [];
    const s = await store.get('settings'); s.people[2].accountId = 'pia'; await store.set('settings', s); // Pia is PM of project 0
    const plan = await store.get('plan'); plan.tasks[0].asked = '2026-12-04'; await store.set('plan', plan);
    const jira = { search: async () => ({ issues: [], isLast: true }), worklogs: async () => [], updateIssue: async (...a) => updates.push(a), addComment: async (...a) => comments.push(a) };
    const svc = createService({ store, jira, today: () => TODAY });
    const answer = (who, date, note) => svc.handle('answerDate', ctx(who), { taskId: 'jira-100', date, note });
    expect((await answer('ana', '2026-12-04')).error).toMatch(/Team date field/); // not set up yet
    await setGeneral(store, { teamDateField: 'customfield_10050' });
    expect((await answer('pia', '2026-12-04')).error).toMatch(/person planned/); // a PM answers in Jira, with the due date
    expect((await answer('ana', 'soon')).error).toMatch(/Choose a date/);
    const owner = (await svc.handle('getWorkspace', ctx('max'), {})).state.tasks.find(t => t.id === 'jira-100'); // planned for Ana (lead)
    expect(owner).toBeTruthy();
    await answer('ana', '2026-12-09', 'test system is booked until then');
    expect(updates.at(-1)).toEqual(['PA-1', { customfield_10050: '2026-12-09' }]);
    const said = comments.at(-1)[1].content[0].content;
    expect(said[0]).toEqual({ type: 'mention', attrs: { id: 'pia' } });
    expect(said.at(-1).text).toBe('Team date: Ana Silva proposes 9 Dec instead of 4 Dec: test system is booked until then.');
    expect((await store.get('plan')).tasks[0].promised).toBe('2026-12-09');
    await answer('max', '2026-12-04'); // the team manager may answer too
    expect(comments.at(-1)[1].content[0].content.at(-1).text).toBe('Team date: Max Lead confirms 4 Dec.');
    expect(dateStatus((await store.get('plan')).tasks[0])).toBe('final');
    expect((await svc.handle('pushToJira', ctx('max'), { taskId: 'jira-100', field: 'duedate' })).error).toMatch(/Unknown Jira update/); // the due date is the PM's
  });

  it('lists open issues of the internal Jira project, for admins and the team manager', async () => {
    const store = await jiraStore(), jql = [];
    const jira = { search: async b => (jql.push(b.jql), { issues: [{ key: 'INT-1', fields: { summary: 'Time off' } }], isLast: true }) };
    const svc = createService({ store, jira, today: () => TODAY });
    expect((await svc.handle('jiraIssues', ctx('ana'), { project: 'INT' })).error).toMatch(/administrators/);
    expect((await svc.handle('jiraIssues', ctx('max'), { project: 'INT" OR 1=1' })).error).toMatch(/Choose a Jira project/);
    expect(await svc.handle('jiraIssues', ctx('max'), { project: 'INT' })).toEqual({ issues: [{ key: 'INT-1', summary: 'Time off' }] });
    expect(jql).toEqual(['project = "INT" AND statusCategory != Done ORDER BY key ASC']);
  });

  it('reads each sync script\'s last run every 5 minutes, for the team manager only', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.sources = [{ name: 'Bugzilla', label: 'from-bugzilla', issue: 'INT-9', every: 15 }, { name: 'Jira Server', label: 'from-jira-server', issue: 'INT-10', every: 15 }];
    await store.set('settings', st);
    // INT-10 was deleted: Jira refuses any search that names it.
    const jira = { worklogs: async () => [], search: async b => {
      if (b.jql.includes('INT-10')) throw new Error('HTTP 400');
      return b.properties ? { issues: [{ key: 'INT-9', properties: { 'relay.sync': { at: '2026-11-26T10:00:00Z', created: 3, updated: '5', closed: 1, errors: 0, note: 'ok' } } }] } : { issues: [], isLast: true };
    } };
    const svc = createService({ store, jira, today: () => TODAY });
    await svc.autoRefresh(Date.parse('2026-11-26T10:05:00Z'));
    expect(await store.get('sync')).toEqual([
      { name: 'Bugzilla', issue: 'INT-9', every: 15, at: '2026-11-26T10:00:00.000Z', created: 3, updated: 5, closed: 1, conflicts: 0, errors: 0, note: 'ok' },
      { name: 'Jira Server', issue: 'INT-10', every: 15, problem: 'Delivery Hub Teams cannot see INT-10.' }
    ]);
    expect((await svc.handle('getWorkspace', ctx('max'), {})).sync).toHaveLength(2);
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).sync).toEqual([]);
  });

  it('resets the demo plan, and for Jira admins the demo settings too', async () => {
    const custom = { ...sampleSettings(), systems: ['DTS', ...sampleSettings().systems.slice(1)], sources: [] };
    const store = memStore({ settings: custom }), svc = createService({ store, jira: null, today: () => TODAY });
    await svc.handle('getWorkspace', ctx('x'), {});
    await svc.handle('apply', ctx('x'), { op: { kind: 'reset' } });
    expect((await store.get('settings')).systems[0]).toBe('DTS'); // not an admin: only the plan
    await svc.handle('apply', ctx('x', true), { op: { kind: 'reset' } });
    expect(await store.get('settings')).toEqual(sampleSettings());
    expect((await store.get('plan')).changes[0].what).toBe('Reset the demo plan and settings');
  });

  it('sets the Jira assignee to the planned owner', async () => {
    const store = await jiraStore(), calls = [];
    const jira = { search: async () => ({ issues: [], isLast: true }), worklogs: async () => [], updateIssue: async (...a) => calls.push(a) };
    const svc = createService({ store, jira, today: () => TODAY });
    expect((await svc.handle('pushToJira', ctx('ana'), { taskId: 'jira-100', field: 'assignee' })).error).toMatch(/team manager/);
    await svc.handle('pushToJira', ctx('max'), { taskId: 'jira-100', field: 'assignee' });
    expect(calls).toEqual([['PA-1', { assignee: { accountId: 'ana' } }]]);
    expect((await store.get('plan')).tasks[0].assignee).toEqual({ id: 'ana', name: 'Ana Silva' });
  });

  it('uses the caller\'s local date only within a day of UTC', () => {
    expect(pickDay('2026-11-25', '2026-11-26')).toBe('2026-11-25');
    expect(pickDay('2026-11-20', '2026-11-26')).toBe('2026-11-26');
    expect(pickDay('nonsense', '2026-11-26')).toBe('2026-11-26');
  });

  it('lets the team manager change their own team\'s settings, but not switch modes, add teams or lock themselves out', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    await svc.handle('addTeam', ctx('max', true), { name: 'Ops' }); // a demo team: admins only
    expect((await svc.handle('listTeams', ctx('max'), {})).teams).toEqual([{ id: 't0', name: 'Team' }]);
    expect((await svc.handle('listTeams', ctx('ana'), {})).error).toMatch(/team managers/);
    expect((await svc.handle('getSettings', ctx('max'), { team: 't1' })).error).toMatch(/administrators/);
    const got = await svc.handle('getSettings', ctx('max'), {});
    expect(got.admin).toBe(false);
    const s = got.settings;
    const saved = await svc.handle('saveSettings', ctx('max'), { settings: { ...s, general: { ...s.general, slotHours: 2 } } });
    expect(saved.settings.general.slotHours).toBe(2);
    const demoted = s.people.map(p => (p.accountId === 'max' ? { ...p, access: 'member' } : p));
    expect((await svc.handle('saveSettings', ctx('max'), { settings: { ...s, people: demoted } })).error).toMatch(/Keep yourself as team manager/);
    expect((await svc.handle('saveSettings', ctx('max'), { switchMode: true })).error).toMatch(/switch between demo and live/);
    expect((await svc.handle('addTeam', ctx('max'), { name: 'X' })).error).toMatch(/administrators/);
  });

  it('reads the work types of connected Jira projects, skipping ones Jira will not show', async () => {
    const jira = { project: async key => { if (key === 'GONE') throw new Error('404'); return { issueTypes: key === 'SUP' ? [{ name: 'Incident' }, { name: 'Task' }] : [{ name: 'Task' }] }; } };
    const svc = createService({ store: liveStore(), jira, today: () => TODAY });
    const r = await svc.handle('jiraWorkTypes', ctx('max'), { keys: ['SUP', 'OPS', 'GONE', 'bad key'] });
    expect(r).toEqual({ workTypes: [{ name: 'Incident', projects: ['SUP'] }, { name: 'Task', projects: ['SUP', 'OPS'] }], failed: ['GONE'] });
    expect((await svc.handle('jiraWorkTypes', ctx('ana'), { keys: ['SUP'] })).error).toMatch(/administrators/);
  });

  it('searches Jira projects by name or key for the team manager', async () => {
    const asked = [], jira = { projects: async q => { asked.push(q); return { values: [{ key: 'SUP', name: 'Support', id: '1' }] }; } };
    const svc = createService({ store: liveStore(), jira, today: () => TODAY });
    expect((await svc.handle('jiraProjects', ctx('max'), { query: '  sup ' })).projects).toEqual([{ key: 'SUP', name: 'Support' }]);
    expect(asked).toEqual(['sup']);
    expect((await svc.handle('jiraProjects', ctx('ana'), { query: 'sup' })).error).toMatch(/administrators/);
  });

  it('reads other Jira projects\' open work assigned to the team at refresh, for the team manager only', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    Object.assign(st.general, { loadProjects: 'OPS, PA' });
    await store.set('settings', st);
    const ops = [
      { key: 'OPS-1', fields: { summary: 'Migration', project: { key: 'OPS' }, assignee: { accountId: 'ana' }, timeestimate: 36000, timeoriginalestimate: 72000, duedate: '2027-01-15', customfield_10015: '2026-12-01' } },
      { key: 'OPS-2', fields: { summary: 'No estimate', project: { key: 'OPS' }, assignee: { accountId: 'ana' } } },
      { key: 'OPS-3', fields: { summary: 'Nothing left', project: { key: 'OPS' }, assignee: { accountId: 'ana' }, timeestimate: 0, timeoriginalestimate: 7200 } },
      { key: 'OPS-4', fields: { summary: 'Someone else', project: { key: 'OPS' }, assignee: { accountId: 'stranger' }, timeoriginalestimate: 7200 } }
    ];
    const queries = [];
    const jira = { search: async ({ jql }) => (queries.push(jql), { issues: jql.includes('"OPS"') ? ops : [], isLast: true }), worklogs: async () => [] };
    const svc = createService({ store, jira, today: () => TODAY });
    expect((await svc.handle('refresh', ctx('max'), {})).error).toBeUndefined();
    expect(queries.find(q => q.includes('OPS'))).toMatch(/^project in \("OPS"\) AND statusCategory != Done AND assignee in \("ana","max","pia"\)/); // PA is connected, so planned instead
    const plan = await store.get('plan');
    expect(plan.external).toEqual([{ key: 'OPS-1', summary: 'Migration', project: 'OPS', who: 0, hours: 10, to: '2027-01-15' }]);
    expect(plan.externalNoEstimate).toBe(1);
    expect((await svc.handle('getWorkspace', ctx('max'), {})).state.external).toHaveLength(1);
    expect((await svc.handle('getWorkspace', ctx('ana'), {})).state.external).toEqual([]);
    const pm = (await svc.handle('getWorkspace', ctx('pia'), {})).state, member = (await svc.handle('getWorkspace', ctx('ana'), {})).state;
    expect(pm.reserve.length).toBeGreaterThan(0);
    expect(pm.reserve.every(r => r.parts === undefined)).toBe(true); // hours only
    expect(member.reserve.filter(r => r.who === 0).every(r => r.parts)).toBe(true); // her own breakdown
    expect(member.reserve.map(r => r.week)).toEqual([...member.reserve.map(r => r.week)].sort((a, b) => a - b)); // the plan carries week to week
    expect((await svc.handle('getWorkspace', ctx('max'), {})).state.reserve).toBeUndefined(); // the manager's browser works it out
  });

  it('measures monthly loads from the hours logged per project in the last three complete months', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.projects[0].load = 'auto';
    await store.set('settings', st);
    const queries = [];
    // Work logs come inline with the search when an issue has 20 or fewer; this one has two, one outside the months.
    const issue = { id: '100', key: 'PA-1', fields: { project: { key: 'PA' }, summary: 'S', worklog: { total: 2, worklogs: [
      { id: '1', author: { accountId: 'ana' }, started: '2026-09-10T09:00:00.000+0000', timeSpentSeconds: 5 * 3600 },
      { id: '2', author: { accountId: 'ana' }, started: '2026-11-02T09:00:00.000+0000', timeSpentSeconds: 3600 }
    ] } } };
    const jira = { search: async ({ jql, fields }) => (queries.push([jql, fields]), { issues: jql.includes('worklogDate') ? [issue] : [], isLast: true }), worklogs: async () => { throw new Error('not needed'); } };
    const svc = createService({ store, jira, today: () => TODAY });
    expect((await svc.handle('measureLoads', ctx('ana'), {})).error).toMatch(/team manager/);
    expect((await svc.handle('measureLoads', ctx('max'), {})).error).toBeUndefined();
    expect(queries[0][0]).toContain('worklogDate >= "2026-08-01" AND worklogDate <= "2026-10-31"');
    expect((await store.get('plan')).loadHistory).toMatchObject({ from: '2026-08-01', to: '2026-10-31', months: 3, hours: { 0: 5 } });
    // The scheduled job measures again once a month has closed, and not before.
    queries.length = 0;
    expect(await svc.autoRefresh(Date.parse('2026-11-26T10:00:00Z'))).toEqual({ refreshed: true });
    expect(queries.filter(([q]) => q.includes('worklogDate'))).toHaveLength(0);
    await createService({ store, jira, today: () => '2026-12-02' }).autoRefresh(Date.parse('2026-12-02T10:00:00Z'));
    expect((await store.get('plan')).loadHistory).toMatchObject({ from: '2026-09-01', to: '2026-11-30', hours: { 0: 6 } });
  });

  it('marks the monthly load measurement as tried before it runs, so a timeout waits a day too', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.projects[0].load = 'auto';
    await store.set('settings', st);
    const marks = [];
    const jira = { search: async ({ jql }) => { if (jql.includes('worklogDate')) marks.push(await store.get('loads-failed')); return { issues: [], isLast: true }; }, worklogs: async () => [] };
    await createService({ store, jira, today: () => TODAY }).autoRefresh(Date.parse('2026-11-26T10:00:00Z'));
    expect(marks).toEqual([TODAY]); // a function killed here would leave the mark, not retry in 5 minutes
    expect((await store.get('plan')).loadHistory).toMatchObject({ to: '2026-10-31' });
  });

  it('pages searches up to each limit: 2000 issues for loads, 500 for timesheets, 500 open issues for a refresh', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.projects[0].load = 'auto';
    await store.set('settings', st);
    // A Jira search with `total` matching issues, served in pages of 100.
    const svcWith = total => {
      let n = 0;
      const search = async () => ({ issues: Array.from({ length: 100 }, () => ({ id: String(++n), key: 'PA-' + n, fields: { project: { key: 'PA' }, summary: 'S', worklog: { total: 0, worklogs: [] } } })), isLast: n >= total, nextPageToken: 't' + n });
      return createService({ store, jira: { search, worklogs: async () => [] }, today: () => TODAY });
    };
    expect((await svcWith(1500).handle('measureLoads', ctx('max'), {})).error).toBeUndefined();
    expect((await svcWith(2500).handle('measureLoads', ctx('max'), {})).error).toMatch(/not measured: more than 2000 issues/);
    expect((await svcWith(400).handle('getWorkspace', ctx('max'), {})).logsWarning).toBe('');
    expect((await svcWith(600).handle('getWorkspace', ctx('max'), {})).logsWarning).toMatch(/More than 500 issues .* Choose a shorter period/);
    const refused = createService({ store, jira: { search: async () => { throw new Error('HTTP 400'); } }, today: () => TODAY });
    expect((await refused.handle('getWorkspace', ctx('max'), {})).logsWarning).toMatch(/could not be read/); // the plan still opens
    expect((await svcWith(600).handle('refresh', ctx('max'), {})).error).toMatch(/more than 500 open issues/);
    // Projects with their own JQL search apart; the limit is on all of them together. 500 from the first, 100 from the second.
    Object.assign(st.projects[0], { jql: 'project = PA' });
    Object.assign(st.projects[1], { jiraKey: 'PA', jql: 'project = PA AND labels = b' });
    await store.set('settings', st);
    expect((await svcWith(450).handle('refresh', ctx('max'), {})).error).toMatch(/more than 500 open issues/);
  });

  it('refuses a change id that is not a short token, since ids are kept in the plan', async () => {
    const svc = createService({ store: await jiraStore(), jira: { search: async () => ({ issues: [], isLast: true }) }, today: () => TODAY });
    const note = { kind: 'note', p: 0, text: 'Hi' };
    expect((await svc.handle('apply', ctx('max'), { op: note, opId: 'x'.repeat(65) })).error).toBe('Unknown change.');
    expect((await svc.handle('apply', ctx('max'), { op: note, opId: crypto.randomUUID() })).error).toBeUndefined();
  });

  it('makes the admin who switches to live the first team manager', async () => {
    const store = memStore(), jira = { myself: async () => ({ displayName: 'Vera Admin' }) };
    const svc = createService({ store, jira, today: () => TODAY });
    const res = await svc.handle('saveSettings', ctx('vera', true), { switchMode: true });
    expect(res.settings.people).toEqual([expect.objectContaining({ name: 'Vera Admin', accountId: 'vera', access: 'team' })]);
    expect((await svc.handle('getWorkspace', ctx('vera'), {})).notMember).toBeUndefined();
  });

  it('searches only the work logs a project manager or member may see', async () => {
    const store = await jiraStore();
    await setGeneral(store, { internalIssue: 'INT-1', absenceToJira: true, absenceIssues: { none: 'ABS-1' } });
    const st = await store.get('settings');
    st.projects[1].jiraKey = 'PB';
    await store.set('settings', st);
    const jql = [], jira = { search: async b => (jql.push(b.jql), { issues: [], isLast: true }), canBrowse: async () => new Set() };
    const svc = createService({ store, jira, today: () => TODAY });
    for (const who of ['pia', 'ana', 'max']) await svc.handle('getWorkspace', ctx(who), {});
    const week = ' AND worklogDate >= "2026-11-23" AND worklogDate <= "2026-11-29"';
    expect(jql).toEqual(['(project in ("PA"))' + week, '(project in ("PA","PB") OR key in ("INT-1","ABS-1"))' + week + ' AND worklogAuthor = currentUser()', '(project in ("PA","PB") OR key in ("INT-1","ABS-1"))' + week]);
  });

  it('reads estimation history only for callers that see or save it', async () => {
    const base = await jiraStore(), read = [], store = { ...base, get: k => (read.push(k), base.get(k)) };
    const svc = createService({ store, jira: { search: async () => ({ issues: [], isLast: true }), canBrowse: async () => new Set() }, today: () => TODAY });
    await svc.handle('getWorkspace', ctx('max'), {}); // stores the plan in today's format first
    read.length = 0;
    await svc.handle('getWorkspace', ctx('ana'), {});
    await svc.handle('getWorkspace', ctx('pia'), {});
    await svc.handle('issuePlan', { ...ctx('anyone'), issueId: '100' }, {});
    expect(read).not.toContain('history');
    await svc.handle('getWorkspace', ctx('max'), {});
    expect(read).toContain('history');
  });

  it('refuses a save when a slower save from the same revision took an expired claim', async () => {
    const base = liveStore();
    // Another save claimed plan-rev:4 over a minute ago and stored revision 4; its claim has expired.
    const store = { ...base, claim: async k => { await base.set('plan', { ...(await base.get('plan')), rev: 4 }); return base.claim(k); } };
    const res = await createService({ store, jira: null, today: () => TODAY }).handle('apply', ctx('max'), { op: { kind: 'note', p: 0, text: 'hi' } });
    expect(res.code).toBe('stale');
    expect((await base.get('plan')).notes[0]).toBeUndefined();
  });

  it('drops time off and tasks added here that ended before the history window, and private time no scheduling reads, at refresh', async () => {
    const store = await jiraStore(), day = '2027-06-01';
    await setGeneral(store, { historyMonths: 1, planStart: '2027-01-04' });
    const M = createModel(await store.get('settings'), day), recent = M.cal.dayIndex('2027-05-20') * M.spd, plan = await store.get('plan');
    // t1 started the day before 'new': it pauses over it. 'before' ended earlier, so nothing reads it any more.
    plan.tasks[1].started = { who: 0, start: recent - M.spd };
    plan.privateTime = [{ id: 'old', who: 0, start: 0, len: 1, name: 'Old' }, { id: 'before', who: 0, start: recent - 2 * M.spd, len: 1, name: 'Before' }, { id: 'new', who: 0, start: recent, len: 1, name: 'New' }];
    plan.leave = [{ who: 0, start: 2, len: 2 }, { who: 0, start: recent + 2, len: 2 }];
    plan.tasks.push({ id: 'u-old', p: 0, s: 1, type: 1, name: 'Done long ago', work: 2, buffer: 0, rank: 5, deps: [], ready: 0, started: { who: 0, start: 4 }, actual: 2 });
    await store.set('plan', plan);
    const jira = { search: async () => ({ issues: [], isLast: true }) };
    expect((await createService({ store, jira, today: () => day }).handle('refresh', ctx('max'), {})).error).toBeUndefined();
    const after = await store.get('plan');
    expect([after.privateTime.map(b => b.id), after.leave.map(l => l.start), after.tasks.map(t => t.id)]).toEqual([['new'], [recent + 2], ['t1']]);
  });

  it('still refreshes when another Jira project is refused, and leaves it out of the 5-minute check', async () => {
    const store = await jiraStore(), plan = await store.get('plan'), now = Date.parse('2026-11-26T10:00:00Z');
    await setGeneral(store, { loadProjects: 'GONE' });
    const found = [{ key: 'GONE-1', summary: 'S', project: 'GONE', who: 0, hours: 4, to: '' }];
    await store.set('plan', { ...plan, refreshedAt: '2026-11-26T09:50:00Z', external: found });
    const queries = [], jira = { search: async ({ jql }) => { queries.push(jql); if (jql.includes('GONE')) throw new Error('HTTP 400'); return { issues: [], isLast: true }; } };
    const svc = createService({ store, jira, today: () => TODAY });
    expect(await svc.autoRefresh(now)).toEqual({ skipped: true });
    expect(queries).toEqual(['project in ("PA") AND updated >= -11m']);
    expect((await svc.handle('refresh', ctx('max'), {})).error).toBeUndefined();
    expect(await store.get('plan')).toMatchObject({ external: found, externalError: expect.stringMatching(/GONE\) could not be read/) }); // the last read stays
  });

  it('lets only Jira admins un-archive a connected project', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.projects[0].archived = true;
    await store.set('settings', st);
    const svc = createService({ store, jira: null, today: () => TODAY });
    const s = (await svc.handle('getSettings', ctx('max'), {})).settings, back = { ...s, projects: s.projects.map((p, i) => (i ? p : { ...p, archived: false })) };
    expect((await svc.handle('saveSettings', ctx('max'), { settings: back })).error).toMatch(/Only Jira administrators/);
  });

  it('measures no work logs when too many issues have time logged, and tries again the next day', async () => {
    const store = await jiraStore(), st = await store.get('settings');
    st.projects[0].load = 'auto';
    await store.set('settings', st);
    let n = 0, runs = 0, fetched = 0;
    const search = async b => {
      if (!b.jql.includes('worklogDate')) return { issues: [], isLast: true };
      if (!b.nextPageToken) runs++;
      return { issues: Array.from({ length: 100 }, () => ({ id: String(++n), key: 'PA-' + n, fields: { project: { key: 'PA' } } })), isLast: false, nextPageToken: 'next' };
    };
    const run = (day, time) => createService({ store, jira: { search, worklogs: async () => (fetched++, []) }, today: () => day }).autoRefresh(Date.parse(day + 'T' + time + 'Z'));
    await run('2026-11-26', '10:00:00');
    await run('2026-11-26', '10:05:00');
    expect([runs, fetched]).toEqual([1, 0]);
    await run('2026-11-27', '10:00:00');
    expect(runs).toBe(2);
  });

  it('gives two teams added at the same moment different ids', async () => {
    const store = liveStore(), svc = createService({ store, jira: null, today: () => TODAY });
    await store.claim('team-id:t1'); // another admin is adding a team right now
    expect((await svc.handle('addTeam', ctx('max', true), { name: 'Ops' })).teams.map(t => t.id)).toEqual(['t0', 't2']);
  });

  it('keeps both teams when another admin\'s add overwrites the list', async () => {
    const store = liveStore(), set = store.set;
    let other = true; // another admin, who read the list before Ops was added, writes theirs right after
    store.set = async (k, v) => { await set(k, v); if (k === 'teams' && other) { other = false; await set('teams', [{ id: 't0', name: 'Team' }, { id: 't9', name: 'Sales' }]); } };
    const res = await createService({ store, jira: null, today: () => TODAY }).handle('addTeam', ctx('max', true), { name: 'Ops' });
    expect(res.teams.map(t => t.id)).toEqual(['t0', 't9', 't1']);
    expect((await store.get('teams')).map(t => t.id)).toEqual(['t0', 't9', 't1']);
  });
});

describe('Forge resolver', () => {
  it('registers every request the pages make', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const pages = ['planner', 'settings', 'issue'].flatMap(d => readdirSync(new URL('../static/' + d, import.meta.url)).filter(f => f.endsWith('.js')).map(f => readFileSync(new URL('../static/' + d + '/' + f, import.meta.url), 'utf8')));
    const names = new Set(pages.join('\n').match(/\bcall\('(\w+)'/g).map(m => m.slice(6, -1)));
    expect([...names].filter(n => !index.includes("'" + n + "'"))).toEqual([]);
  });
});

describe('availability', () => {
  it('skips holidays and days a part-timer does not work', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), plan = M.schedule(sampleState(settings));
    const christmas = M.cal.dayIndex('2026-12-25') * M.spd, dev = 3;
    expect(M.off(0, christmas)).toBe(true);
    expect(M.off(dev, 4 * M.spd)).toBe(true); // Friday
    for (const x of plan.values()) if (Number.isFinite(x.start)) expect(M.off(x.who, x.start)).toBe(false);
    expect(plan.get('a8')).toMatchObject({ who: dev, start: 6, end: 14 }); // Thu, then Mon — Dev's Friday is skipped
  });

  it('plans after every prerequisite', () => {
    const settings = sampleSettings(), M = createModel(settings, TODAY), state = sampleState(settings);
    state.tasks.find(t => t.id === 'b0').deps = ['a0', 'a1'];
    const plan = M.schedule(state);
    expect(plan.get('b0').start).toBeGreaterThanOrEqual(Math.max(plan.get('a0').end, plan.get('a1').end));
  });

  it('turns an old single prerequisite into a list', () => {
    const settings = sampleSettings();
    const n = normalize({ ...sampleState(settings), tasks: [{ id: 'x', after: 'y' }] }, settings);
    expect(n.tasks[0]).toEqual({ id: 'x', deps: ['y'] });
  });
});

describe('monthly capacity', () => {
  const setup = () => {
    const settings = sampleSettings();
    settings.people = settings.people.slice(0, 2).map(p => ({ ...p, skills: [0] }));
    settings.people.push({ ...settings.people[1], name: 'Cy Spare', skills: [0] });
    settings.projects = [
      { ...settings.projects[0], name: 'Support', lead: 0, back: 1, load: 'fixed', loadHours: 300 },
      { ...settings.projects[1], name: 'Orphan', lead: null, back: null, load: 'fixed', loadHours: 10 }
    ];
    const M = createModel(settings, '2026-12-01'), state = { ...emptyState(settings), leave: [{ who: 0, start: M.cal.dayIndex('2026-12-07') * M.spd, len: 2 * M.spd }],
      external: [{ key: 'OPS-1', summary: 'X', who: 1, hours: 20, to: '' }] };
    return { M, state, c: capacity(M, state, M.schedule(state), '2026-12-01', 2) };
  };

  it('takes time off and public holidays out of each person\'s gross hours', () => {
    const { c } = setup(), [ana, ben] = c.rows, dec = 23 * 8; // 23 weekdays; 24, 25 and 31 Dec are holidays
    expect(c.months.map(m => m.key)).toEqual(['2026-12', '2027-01']);
    expect(ana.months[0]).toMatchObject({ gross: dec, absence: 24 + 16, net: dec - 40 });
    expect(ben.months[0]).toMatchObject({ gross: dec, absence: 24, net: dec - 24 });
  });

  it('spreads undated other work over the horizon and gives monthly load to the lead, then the backup, up to the target', () => {
    const { c } = setup(), [ana, ben] = c.rows, [support, orphan] = c.loads, dec = c.months[0];
    expect(c.external[0]).toMatchObject({ provisional: true });
    expect(ben.months[0].other).toBeCloseTo(20 * 23 / 44); // Dec and Jan weekdays: 23 + 21
    expect(support.months[0].lead).toBeCloseTo(0.85 * 144);
    expect(support.months[0].back).toBeCloseTo(0.85 * 160 - 20 * 23 / 44);
    expect(support.months[0].gap).toBeCloseTo(300 - support.months[0].lead - support.months[0].back);
    expect([ana.months[0].health, ben.months[0].health]).toEqual(['Healthy', 'Healthy']);
    expect(orphan.months[0]).toMatchObject({ lead: 0, back: 0, gap: 10 });
    expect(c.totals[0].gap).toBeCloseTo(support.months[0].gap + 10);
    const text = c.insights.map(x => x.text).join('\n');
    expect(text).toMatch(/Orphan: 20h not covered, and it has no lead\./);
    expect(text).toMatch(/Support: .* Cy Spare has .*h free and covers Controls\./);
    expect(text).toMatch(/no due date/);
    expect(dec.label).toBe('Dec 2026');
  });

  it('labels health by utilization and finds past and coming months', () => {
    expect([[0, 0], [40, 100], [85, 100], [90, 100], [101, 100]].map(([p, n]) => health(p, n, 85))).toEqual(['No capacity', 'Underused', 'Healthy', 'Stretched', 'Over']);
    expect(pastMonths('2027-01-15')).toEqual({ from: '2026-10-01', to: '2026-12-31' });
    expect(monthsFrom('2026-11-27', 3).map(m => m.to)).toEqual(['2026-11-30', '2026-12-31', '2027-01-31']);
  });

  it('validates capacity settings', () => {
    const s = sampleSettings();
    Object.assign(s.general, { targetUtilization: 80, loadProjects: 'ops, sec' });
    Object.assign(s.projects[0], { load: 'fixed', loadHours: 12 });
    const v = validateSettings(s, s);
    expect(v.general).toMatchObject({ targetUtilization: 80, loadProjects: 'OPS, SEC', loadDefault: 40 });
    expect(v.projects[0]).toMatchObject({ load: 'fixed', loadHours: 12 });
    expect(v.projects[3].load).toBe('off');
    expect(() => validateSettings({ ...s, general: { ...s.general, loadProjects: 'not a key' } }, s)).toThrow(/not a project key/);
  });
});

describe('setup script', () => {
  it('refuses anything but a plain Jira Cloud site, before running any command', async () => {
    const { spawnSync } = await import('node:child_process');
    for (const arg of [undefined, 'example.com', 'x.atlassian.net; echo hacked', '$(id).atlassian.net', '-s.atlassian.net']) {
      const r = spawnSync('node', ['scripts/setup.mjs', ...(arg ? [arg] : [])], { encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Usage: npm run setup');
      expect(r.stdout).toBe('');
    }
  });
});

describe('reserved time settings', () => {
  it('keeps overhead hours per week and the no-Fridays flag on factors', () => {
    const s = sampleSettings();
    s.general.overheadHours = 10;
    s.factors = s.factors.map((f, i) => (i ? f : { ...f, noFriday: true })); // FACTORS is shared: copy, don't mutate
    const v = validateSettings(s);
    expect(v.general.overheadHours).toBe(10);
    expect(v.factors[0].noFriday).toBe(true);
    expect(v.factors[1].noFriday).toBe(false);
    expect(() => validateSettings({ ...s, general: { ...s.general, overheadHours: 41 } })).toThrow(/Overhead/);
    expect(GENERAL.overheadHours).toBe(0);
  });
});

describe('reserved time', () => {
  // Two engineers on one project; Mon 30 Nov 2026 is today and workday 0 (4h slots, 2 per day; Friday = slots 8, 9).
  const setup = (general = {}, extra = {}, today = '2026-11-30') => {
    const settings = sampleSettings();
    settings.general = { ...settings.general, ...general };
    settings.people = settings.people.slice(0, 2).map(p => ({ ...p, skills: [0], days: [0, 1, 2, 3, 4], hoursPerDay: 8 }));
    settings.projects = [{ ...settings.projects[0], name: 'Grid', lead: 0, back: 1, load: 'off', factors: [] }];
    settings.factors = [...settings.factors, { id: 'prod', name: 'Production', multiplier: 1, label: 'production', field: '', fieldValues: '', noFriday: true }];
    const M = createModel(settings, today);
    return { settings, M, state: { ...emptyState(settings), ...extra } };
  };
  const task = (id, slots, more = {}) => ({ id, p: 0, s: 0, type: 0, name: id, work: slots, buffer: 0, rank: 1, deps: [], ready: 0, ...more });

  it('never plans production work on a Friday', () => {
    const { M, state } = setup({}, { tasks: [task('p', 3, { ready: 6, factors: ['prod'] }), task('q', 3, { ready: 6, rank: 2, prefer: 1 })] });
    const plan = M.schedule(state);
    expect(plan.get('p').at).toEqual([6, 7, 10]); // Thursday, then Monday
    expect(plan.get('q').at).toEqual([6, 7, 8]);  // not production: Friday is fine
  });

  it('counts a project factor as production too, and refuses a production fixed start on a Friday', () => {
    const { settings, M, state } = setup({}, { tasks: [task('p', 2, { ready: 8 })] }); // ready on Friday
    settings.projects[0].factors = ['prod'];
    const M2 = createModel(settings, '2026-11-30');
    expect(M2.schedule(state).get('p').at).toEqual([10, 11]); // Monday
    expect(M.schedule(state).get('p').at).toEqual([8, 9]);    // without the factor: Friday
    expect(() => M2.applyOp(state, { kind: 'draft', v: { kind: 'timing', taskId: 'p', stamp: '2026-12-04' } }, { person: 0 })).toThrow(/Fridays/);
    expect(() => M.applyOp(state, { kind: 'draft', v: { kind: 'timing', taskId: 'p', stamp: '2026-12-04' } }, { person: 0 })).not.toThrow();
  });

  it('starts a production task fixed on a Friday before that was refused on its first planned slot', () => {
    const { M, state } = setup({}, { tasks: [task('p', 2, { factors: ['prod'] })], fixed: [{ taskId: 'p', start: 8, preferred: 0 }] }, '2026-12-07');
    expect(M.schedule(state).get('p')).toMatchObject({ who: 0, start: 10, at: [10, 11] }); // Monday
    const { next } = M.applyOp(state, { kind: 'start', taskId: 'p' }, { person: 0 });
    expect(M.schedule(next).get('p')).toMatchObject({ start: 10, at: [10, 11] });
  });

  it('marks a task added in Delivery Hub Teams as production', () => {
    const { M, state } = setup();
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'queued', p: 0, s: 0, type: 0, name: 'Patch prod', hours: 8, buffer: 0, start: 0, production: 'on' } }, { person: 0 });
    expect(next.tasks.at(-1).factors).toEqual(['prod']);
  });

  it('keeps the production flag on tasks a PM may not see, so their plan matches the server\'s', async () => {
    // Ana covers both projects; Pia is the PM of Grid only, so Ops' production task reaches her hidden.
    const { settings } = setup();
    settings.demo = false;
    settings.people = [{ ...settings.people[0], access: 'member', accountId: 'ana', pmProjects: [] }, { ...settings.people[1], skills: [], access: 'pm', accountId: 'pia', pmProjects: [0] }];
    settings.projects = [settings.projects[0], { ...settings.projects[0], name: 'Ops' }].map(p => ({ ...p, back: null }));
    const tasks = [task('prod', 6, { p: 1, ready: 4, factors: ['prod'] }), task('fri', 2, { ready: 8, rank: 2 })]; // Wednesday; Friday
    const svc = createService({ store: memStore({ settings, plan: { ...emptyState(settings), tasks } }), jira: null, today: () => '2026-11-30' });
    const server = createModel(settings, '2026-11-30').schedule(normalize({ ...emptyState(settings), tasks }, settings));
    for (const id of ['pia', 'ana']) {
      const ws = await svc.handle('getWorkspace', { accountId: id, isAdmin: async () => false }, {});
      const plan = createModel(ws.settings, ws.today).schedule(ws.state);
      expect(tasks.map(t => plan.get(t.id).at)).toEqual(tasks.map(t => server.get(t.id).at));
    }
    expect(server.get('fri').at).toEqual([8, 9]);
  });

  it('plans a long task when the backup alone would need more than 50 weeks, and still refuses someone with no working time', () => {
    // 440 h of production work: the backup (Mon and Fri, overhead on Friday) has 8 h a week for it, 55 weeks.
    const { settings, state } = setup({ overheadHours: 4 }, { tasks: [task('long', 110, { factors: ['prod'] })] });
    settings.people[1].days = [0, 4];
    expect(createModel(settings, '2026-11-30').schedule(state).get('long').who).toBe(0);
    settings.people[0].days = [];
    settings.people[1].skills = [];
    expect(() => createModel(settings, '2026-11-30').schedule(state)).toThrow(/has no working time/);
  });

  it('marks started work waiting when it paused over private time, recording the slots actually worked', () => {
    // Started Monday morning, private time Tuesday morning (slot 2): 12 h spent are slots 0, 1 and 3.
    const { M, state } = setup({}, { privateTime: [{ id: 'pt', who: 0, start: 2, len: 1, name: 'Dentist' }], tasks: [task('w', 6, { started: { who: 0, start: 0 } })] });
    const pause = v => M.applyOp(state, { kind: 'draft', v: { kind: 'pause', taskId: 'w', reason: 'Vendor', ...v } }, { person: 0 }).next.tasks[0];
    const t = pause({ used: 12 });
    expect(t.history).toEqual([{ who: 0, start: 0, end: 2 }, { who: 0, start: 3, end: 4 }]);
    expect(t).toMatchObject({ ready: 4, firstStart: 0, wait: { who: 0, reason: 'Vendor' } });
    expect(pause({ used: 0 })).toMatchObject({ history: [], ready: 0 });
    expect(() => pause({ used: 28 })).toThrow(/hours already spent/); // more than the 24 h planned
  });

  it('lets someone who works only Fridays do production work on them', () => {
    const { settings, state } = setup({}, { leave: [{ who: 0, start: 0, len: 20 }], tasks: [task('p', 2, { factors: ['prod'] })] });
    settings.people[1].days = [4];
    expect(createModel(settings, '2026-11-30').schedule(state).get('p')).toMatchObject({ who: 1, at: [8, 9] });
  });

  const row = (M, state, who, week) => M.reserve(state).find(r => r.who === who && r.week === week);

  it('reserves overhead per week, less for time off and before today', () => {
    const { M, state } = setup({ overheadHours: 10 }, { leave: [{ who: 0, start: 0, len: 4 }] }); // person 0 off Mon–Tue
    expect(row(M, state, 0, 0).parts.overhead).toBeCloseTo(6);
    expect(row(M, state, 1, 0).parts.overhead).toBeCloseTo(10);
    const late = setup({ overheadHours: 10 }, {}, '2026-12-02'); // Wednesday
    expect(row(late.M, late.state, 1, 0).parts.overhead).toBeCloseTo(6);
  });

  it('spreads other Jira work to its due date; overdue work counts today', () => {
    const { M, state } = setup({}, { external: [{ key: 'OPS-1', who: 1, hours: 10, to: '2026-12-04' }, { key: 'OPS-2', who: 0, hours: 3, to: '2026-11-01' }] });
    expect(row(M, state, 1, 0).parts.other).toBeCloseTo(10);
    expect(row(M, state, 1, 1)).toBeUndefined();
    expect(row(M, state, 0, 0).parts.other).toBeCloseTo(3);
  });

  it('reserves only the share inside the horizon of other Jira work due after it', () => {
    // Due Fri 3 Dec 2027, workday 264: 10 h over 265 weekdays, of which the 26 weeks keep 130.
    const { M, state } = setup({}, { external: [{ key: 'OPS-1', who: 1, hours: 10, to: '2027-12-03' }] });
    expect(row(M, state, 1, 0).parts.other).toBeCloseTo(50 / 265);
    expect(M.reserve(state).reduce((s, r) => s + r.hours, 0)).toBeCloseTo(1300 / 265);
  });

  it('gives monthly support to the lead, and to the backup while the lead is away', () => {
    // 23 h a month: 23/21 h a day in November (21 weekdays), 1 h a day in December (23). Lead away Mon 30 Nov and Tue 1 Dec.
    const { settings, state } = setup({}, { leave: [{ who: 0, start: 0, len: 4 }] });
    settings.projects[0] = { ...settings.projects[0], load: 'fixed', loadHours: 23 };
    settings.holidays = [];
    const M = createModel(settings, '2026-11-30');
    expect(row(M, state, 1, 0).parts.support).toBeCloseTo(23 / 21 + 1); // backup covers the lead's two days
    expect(row(M, state, 0, 0).parts.support).toBeCloseTo(3);
    expect(row(M, state, 0, 1).parts.support).toBeCloseTo(5);
  });

  const held = (plan, w, from, to) => [...plan.reserved[w]].filter(s => s >= from && s < to).sort((a, b) => a - b);

  it('places reserved time as whole slots, Fridays first, carrying part of a slot to the next week', () => {
    const { M, state } = setup({ overheadHours: 10 });
    const plan = M.schedule(state);
    expect(held(plan, 0, 0, 10)).toEqual([8, 9]);       // 8 h, 2 h carried
    expect(held(plan, 0, 10, 20)).toEqual([17, 18, 19]); // 12 h: Friday, then Thursday afternoon
  });

  it('plans queued work around reserved time instead of pushing it out', () => {
    const { M, state } = setup({ overheadHours: 8 }, { tasks: [task('big', 10)] });
    const plan = M.schedule(state), x = plan.get('big');
    expect(x.at).toHaveLength(10);
    expect(x.at.some(s => plan.reserved[x.who].has(s))).toBe(false);
    expect(x.end).toBeLessThan(2 * M.weekSlots); // finishes in week 1, not months later
  });

  it('pauses a started task over reserved time, as if it were queued', () => {
    const { M, state } = setup({ overheadHours: 8 }, { tasks: [task('big', 20)] });
    const queued = M.schedule(state), started = M.schedule({ ...state, tasks: [task('big', 20, { started: { who: 0, start: 0 } })] });
    expect(queued.get('big')).toMatchObject({ who: 0, end: 24 }); // Fridays held: 0-7, 10-17, 20-23
    expect(started.get('big')).toEqual(queued.get('big'));
    expect(started.overflow).toEqual([]);
  });

  it('keeps a fixed start on a slot reserved time would otherwise take', () => {
    const { M, state } = setup({ overheadHours: 8 }, { tasks: [task('f', 2)], fixed: [{ taskId: 'f', start: 9, preferred: 0 }] }); // Friday afternoon
    const plan = M.schedule(state);
    expect(plan.get('f')).toMatchObject({ who: 0, start: 9, at: [9, 10] });
    expect(held(plan, 0, 0, 10)).toEqual([7, 8]);
  });

  it('keeps loading when started work runs into a fixed start, and refuses changes that cause it', () => {
    const { settings } = setup({ overheadHours: 8 });
    settings.people[1].skills = []; // only Ana covers Grid
    const M = createModel(settings, '2026-11-30'), M0 = createModel({ ...settings, general: { ...settings.general, overheadHours: 0 } }, '2026-11-30');
    const state = { ...emptyState(settings), tasks: [task('big', 8, { started: { who: 0, start: 0 } }), task('f', 2, { rank: 2 })], fixed: [{ taskId: 'f', start: 8, preferred: 0 }] };
    expect(M0.schedule(state).get('f')).toMatchObject({ start: 8, at: [8, 9] }); // fitted before the overhead
    expect(M.schedule(state).get('f')).toMatchObject({ who: 0, start: 10, at: [10, 11], late: true }); // big pauses over Thu 6-7, ends Friday
    expect(() => M.applyOp(state, { kind: 'draft', v: { kind: 'extend', taskId: 'big', hours: 4 } }, { person: 0 })).not.toThrow(); // already at risk
    const timing = { kind: 'draft', v: { kind: 'timing', taskId: 'f', stamp: '2026-12-01' } }; // Tuesday: big is still running
    expect(() => M0.applyOp(state, timing, { person: 0 })).toThrow('No qualified contact is available for Grid · f on its fixed start date, 1 Dec.');
    expect(() => M.applyOp(state, timing, { person: 0 })).toThrow('No qualified contact is available for Grid · f on its fixed start date, 1 Dec.');
  });

  it('reports a week with more reserved time than free time', () => {
    const { M, state } = setup({ overheadHours: 40 }, { external: [{ key: 'OPS-1', who: 0, hours: 8, to: '2026-12-04' }] });
    expect(M.schedule(state).overflow).toContainEqual({ who: 0, week: 0, hours: 8 });
  });

  it('uses reserved hours sent by the server when the Jira work behind them is hidden', () => {
    const { M, state } = setup({}, { reserve: [{ who: 1, week: 0, hours: 8 }] });
    expect(held(M.schedule(state), 1, 0, 10)).toEqual([8, 9]);
  });

  it('shows reserved slots as their own kind, and the PM sees the backup\'s real free time', () => {
    // Lead away all of week 1; the backup has 16 h of other Jira work to Fri 11 Dec.
    // 16 h over 10 weekdays = 8 h a week: two 4 h slots on Friday 11 Dec (slots 18, 19).
    const { M, state } = setup({}, { leave: [{ who: 0, start: 10, len: 10 }], external: [{ key: 'OPS-1', who: 1, hours: 16, to: '2026-12-11' }] });
    const plan = M.schedule(state), kinds = slotKinds(M, state, plan, 1, 10, 10);
    expect(kinds.slice(8)).toEqual(['reserved', 'reserved']);
    expect(kinds.filter(k => k === 'free')).toHaveLength(8);
    expect(slotCounts(kinds, 0, 10)).toMatchObject({ open: 8, soFar: 10 }); // reserved is working time, not open
  });

  it('counts overhead on the Capacity page and warns about overfull weeks', () => {
    const { M, state } = setup({ overheadHours: 40 }, { external: [{ key: 'OPS-1', who: 0, hours: 8, to: '2026-12-04' }] });
    const c = capacity(M, state, M.schedule(state), '2026-11-30', 2);
    expect(c.rows[0].months[0].overhead).toBeCloseTo(8); // Mon 30 Nov: two slots of 40 h / 10 slots
    expect(c.rows[0].months[0].total).toBeCloseTo(8 + 8 / 5); // with a day of the other Jira work
    expect(c.insights.some(i => /8h more reserved time than free time in the week of 30 Nov/.test(i.text))).toBe(true);
  });
});

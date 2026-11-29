import { describe, it, expect } from 'vitest';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';
import { schedule } from '../src/scheduler/schedule.js';
import { scheduleQuality, health, planMetrics, insights, DEFAULT_HEALTH_RULES } from '../src/scheduler/quality.js';

const D = 480, MON = '2026-11-30';
const plan = (tasks, links = [], extra = {}) => ({ projectStart: MON, calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, ...t })), links, ...extra });
const ana = [{ resource: 'ana', units: 100 }];
const fs = (from, to, lag = 0, type = 'FS') => ({ from, to, type, lag });

describe('scheduleQuality', () => {
  // s → a →(SS+1d) b → e → f, a →(FS−1d) c (MSO) → f, s → g (deadline) → f, d floats alone.
  const p = plan([
    { id: 's', milestone: true, done: true },
    { id: 'a', assignments: ana, done: true },
    { id: 'b', duration: 50 * D, assignments: ana },
    { id: 'c', constraint: { type: 'MSO', date: '2026-12-01' } },
    { id: 'd', assignments: ana },
    { id: 'e', assignments: ana },
    { id: 'g', duration: 3 * D, deadline: '2026-12-01', assignments: ana },
    { id: 'f', milestone: true },
  ], [fs('s', 'a'), fs('a', 'b', D, 'SS'), fs('a', 'c', -D), fs('b', 'e'), fs('e', 'f'), fs('c', 'f'), fs('s', 'g'), fs('g', 'f')]);
  const today = '2026-12-10', baseline = new Map(['s', 'a', 'd'].map(id => [id, [id, MON, MON, D]]).concat([['c', ['c', '2026-12-01', '2026-12-01', D]]]));
  const q = Object.fromEntries(scheduleQuality(p, schedule(p, { today }), { today, baseline }).map(c => [c.check, c]));

  it('flags each DCMA-style check with the offending tasks', () => {
    expect(q.logic).toMatchObject({ ids: ['d'], total: 8, pass: false });
    expect(q.leads).toMatchObject({ ids: ['c'], count: 1, total: 8 });
    expect(q.lags).toMatchObject({ ids: ['b'], count: 1 });
    expect(q.relationships).toMatchObject({ ids: ['b'], pct: 12.5, threshold: 10, pass: false });
    expect(q.hardConstraints).toMatchObject({ ids: ['c'], pass: false });
    expect(q.highFloat.ids).toEqual(['d']);
    expect(q.negativeFloat.ids).toEqual(['s', 'g']);
    expect(q.longDuration).toMatchObject({ ids: ['b'], total: 6 });
    expect(q.missed.ids).toEqual(['c', 'd', 'g']);
    expect(q.resources).toMatchObject({ ids: ['c'], total: 6 });
    expect(q.bei).toMatchObject({ count: 2, total: 4, pct: 50, pass: false, ids: ['c', 'd'] });
  });

  it('passes a clean chain and skips BEI without a baseline', () => {
    const c = plan([{ id: 'a', assignments: ana }, { id: 'b', assignments: ana }, { id: 'c', assignments: ana }], [fs('a', 'b'), fs('b', 'c')]);
    const checks = scheduleQuality(c, schedule(c), {});
    expect(checks.every(x => x.pass)).toBe(true);
    expect(checks.find(x => x.check === 'bei')).toBeUndefined();
  });
});

describe('health', () => {
  it('lets the worst triggered rule win and lists every reason', () => {
    expect(health({ spi: 0.9 })).toEqual({ status: 'amber', reasons: [DEFAULT_HEALTH_RULES[0].label] });
    const h = health({ spi: 0.8, overdueTasks: 2, cpi: 1.1 });
    expect(h.status).toBe('red');
    expect(h.reasons).toHaveLength(3);
  });
  it('skips missing metrics and accepts custom rules', () => {
    expect(health({ spi: null, cpi: undefined, overdueTasks: 0 })).toEqual({ status: 'green', reasons: [] });
    expect(health({ x: 5 }, [{ metric: 'x', op: '>=', value: 5, status: 'red', label: 'X' }])).toEqual({ status: 'red', reasons: ['X'] });
  });
});

describe('planMetrics', () => {
  it('counts overdue, negative slack, late milestones and finish variance', () => {
    const p = plan([{ id: 'a', duration: 2 * D, progress: 50 }, { id: 'm', milestone: true, deadline: MON }], [fs('a', 'm')]);
    const baseline = new Map([['m', ['m', MON, MON, 0]]]);
    expect(planMetrics(p, schedule(p), { today: '2026-12-10', baseline })).toEqual({
      overdueTasks: 2, negativeSlackTasks: 2, lateMilestones: 1, criticalTasks: 2, percentComplete: 50, finishVarianceDays: 1,
    });
    expect(planMetrics(p, schedule(p), {}).finishVarianceDays).toBeNull();
  });
});

describe('insights', () => {
  const run = (tasks, links = [], opts = {}, extra = {}) => { const p = plan(tasks, links, extra); return insights(p, schedule(p, { today: opts.today }), opts); };
  const find = (list, kind) => list.find(i => i.kind === kind);

  it('reports nothing for a clean, staffed chain', () => {
    expect(run([{ id: 'a', assignments: ana }, { id: 'b', assignments: ana }], [fs('a', 'b')])).toEqual([]);
  });
  it('negative slack and a missed deadline', () => {
    const list = run([{ id: 'a', key: 'P-1', duration: 3 * D, deadline: '2026-12-01', assignments: ana }]);
    expect(find(list, 'negative-slack')).toMatchObject({ severity: 'high', ids: ['a'] });
    expect(find(list, 'negative-slack').text).toMatch(/Target completion date is at risk: P-1/);
    expect(find(list, 'deadline').text).toMatch(/Delivery risk/);
  });
  it('critical tasks overdue or starting later than baselined', () => {
    expect(find(run([{ id: 'a', assignments: ana }], [], { today: '2026-12-10' }), 'critical-late').ids).toEqual(['a']);
    const baseline = new Map([['b', ['b', MON, MON, D]]]);
    const late = find(run([{ id: 'a', assignments: ana }, { id: 'b', assignments: ana }], [fs('a', 'b')], { baseline }), 'critical-late');
    expect(late).toMatchObject({ ids: ['b'] });
    expect(late.text).toMatch(/Downstream milestones may be affected/);
  });
  it('overbooked engineers by name', () => {
    const i = find(run([{ id: 'a', assignments: ana }], [], { overallocations: [{ resource: 'ana', from: MON, to: MON, peak: 150 }] }, { resources: [{ id: 'ana', name: 'Ana' }] }), 'overallocation');
    expect(i).toMatchObject({ ids: ['ana'], text: 'Engineer is overbooked: Ana (peak 150%).' });
  });
  it('spent over estimate and low CPI', () => {
    const list = run([{ id: 'a', name: 'Build', estimate: D, spent: 2 * D, assignments: ana }], [], { cpi: 0.85 });
    expect(find(list, 'cost-overrun').text).toMatch(/Potential cost overrun: Build/);
    expect(find(list, 'cpi')).toMatchObject({ severity: 'high', text: expect.stringMatching(/Likely cost overrun/) });
    expect(find(run([{ id: 'a', assignments: ana }], [], { cpi: 0.95 }), 'cpi')).toBeUndefined();
  });
  it('tasks without a predecessor except the first', () => {
    expect(find(run([{ id: 'a', assignments: ana }, { id: 'b', assignments: ana }]), 'incomplete-logic')).toMatchObject({ severity: 'low', ids: ['b'], text: expect.stringMatching(/Potentially incomplete schedule/) });
  });
  it('unstaffed work starting within 14 days', () => {
    const list = run([{ id: 'a' }, { id: 'b', assignments: ana }, { id: 'm', milestone: true }], [fs('a', 'b'), fs('b', 'm')], { today: '2026-11-27' });
    expect(find(list, 'staffing')).toMatchObject({ ids: ['a'], text: expect.stringMatching(/Staffing risk/) });
  });
  it('in progress with no time logged, and progress trailing elapsed time', () => {
    const list = run([{ id: 'a', duration: 4 * D, statusCategory: 'indeterminate', progress: 10, spent: 0, assignments: ana }], [], { today: '2026-12-03' });
    expect(find(list, 'reporting').text).toMatch(/Possible execution\/reporting issue/);
    expect(find(list, 'likely-late').text).toMatch(/Likely to finish late/);
    expect(find(run([{ id: 'a', duration: 4 * D, statusCategory: 'indeterminate', progress: 60, spent: D, assignments: ana }], [], { today: '2026-12-03' }), 'likely-late')).toBeUndefined();
  });
  it('finish slipping past the baseline and milestones without slack', () => {
    const baseline = new Map([['a', ['a', MON, '2026-12-01', 2 * D]]]);
    const list = run([{ id: 'a', duration: 10 * D, assignments: ana }, { id: 'm', milestone: true }], [fs('a', 'm')], { baseline });
    expect(find(list, 'deterioration')).toMatchObject({ ids: ['a'], text: expect.stringMatching(/Schedule deterioration/) });
    expect(find(list, 'milestone-risk').ids).toEqual(['m']);
  });
  it('sorts high severity first', () => {
    const list = run([{ id: 'a', duration: 3 * D, deadline: MON, statusCategory: 'indeterminate' }, { id: 'b' }], [], { cpi: 0.5, today: '2026-11-27' });
    const rank = { high: 0, medium: 1, low: 2 };
    expect(list.map(i => rank[i.severity])).toEqual([...list.map(i => rank[i.severity])].sort());
    expect(new Set(list.map(i => i.severity))).toEqual(new Set(['high', 'medium', 'low']));
  });
});

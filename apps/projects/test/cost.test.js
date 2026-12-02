import { describe, it, expect } from 'vitest';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';
import { schedule } from '../src/scheduler/schedule.js';
import { taskCosts, actualCosts, earnedValue, monthly, costAlerts } from '../src/scheduler/cost.js';

const D = 480, MON = '2026-11-30';
const plan = (tasks, links = [], extra = {}) => ({ projectStart: MON, calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, ...t })), links, ...extra });
const ana = { id: 'ana', accountId: 'acc-ana', rates: [{ from: '2026-01-01', rate: 80 }, { from: '2027-01-01', rate: 90 }] };
const ivo = { id: 'ivo', accountId: 'acc-ivo', rates: [{ from: '2026-01-01', rate: 60 }] };

// S = { a: 2 days Ana 100% + Ivo 50% non-billable + 500 licence, b: 4 days over New Year when Ana's rate goes 80 → 90 }, m milestone.
const p = plan([
  { id: 'S' },
  { id: 'a', parent: 'S', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }, { resource: 'ivo', units: 50, billable: false }], costs: [{ name: 'Licence', amount: 500, kind: 'fixed' }] },
  { id: 'b', parent: 'S', duration: 4 * D, constraint: { type: 'MSO', date: '2026-12-30' }, assignments: [{ resource: 'ana', units: 100 }] },
  { id: 'm', milestone: true },
]);
const r = schedule(p);

describe('planned cost', () => {
  it('time-phases labor at the rate on each day, adds fixed costs, splits billable and rolls up', () => {
    const c = taskCosts(p, r, [ana, ivo]);
    expect(c.get('a')).toEqual({ labor: 1760, fixed: 500, total: 2260, work: 3 * D, billable: 1780, nonBillable: 480 });
    expect(c.get('b')).toEqual({ labor: 2 * 8 * 80 + 2 * 8 * 90, fixed: 0, total: 2720, work: 4 * D, billable: 2720, nonBillable: 0 });
    expect(c.get('S')).toEqual({ labor: 4480, fixed: 500, total: 4980, work: 7 * D, billable: 4500, nonBillable: 480 });
    expect(c.get('m').total).toBe(0);
    expect(c.get('project')).toEqual(c.get('S'));
  });
});

describe('actual cost', () => {
  it('prices worklogs by author rate on the date, lists unknown authors and rolls up', () => {
    const logs = [
      { issueId: 'a', accountId: 'acc-ana', date: MON, minutes: 480 },
      { issueId: 'b', accountId: 'acc-ana', date: '2027-01-04', minutes: 60 },
      { issueId: 'a', accountId: 'ghost', date: MON, minutes: 120 },
      { issueId: 'not-in-plan', accountId: 'acc-ana', date: '2026-12-01', minutes: 60 },
    ];
    const { byTask, unknownAuthors } = actualCosts(p, logs, [ana, ivo]);
    expect(byTask.get('a')).toEqual({ minutes: 600, cost: 640 });
    expect(byTask.get('b')).toEqual({ minutes: 60, cost: 90 });
    expect(byTask.get('S')).toEqual({ minutes: 660, cost: 730 });
    expect(byTask.get('project')).toEqual({ minutes: 720, cost: 810 });
    expect(unknownAuthors).toEqual(['ghost']);
  });
});

describe('earned value', () => {
  const boss = { id: 'boss', rates: [{ from: '2026-01-01', rate: 100 }] };
  const ev = plan([
    { id: 'S' },
    { id: 'a', parent: 'S', duration: 10 * D, progress: 40, assignments: [{ resource: 'boss', units: 100 }] },
    { id: 'b', parent: 'S', duration: 10 * D, done: true, costs: [{ name: 'Cable', amount: 1500, kind: 'material', date: '2026-12-01' }, { name: 'Later', amount: 999, kind: 'fixed', date: '2026-12-20' }] },
  ]);
  const er = schedule(ev), costs = taskCosts(ev, er, [boss]);
  const baseline = new Map([['a', ['a', MON, '2026-12-11', 10 * D, 8000, 10 * D]], ['b', ['b', MON, '2026-12-11', 10 * D, 2000, 0]]]);
  const actual = { byTask: new Map([['a', { minutes: 2400, cost: 4000 }], ['S', { minutes: 2400, cost: 4000 }], ['project', { minutes: 2400, cost: 4000 }]]) };

  it('matches the hand-computed numbers for a leaf', () => {
    expect(costs.get('a').total).toBe(8000);
    const { byTask, noBaseline } = earnedValue(ev, er, { baseline, costs, actual, statusDate: '2026-12-04' });
    expect(byTask.get('a')).toEqual({ bac: 8000, pv: 4000, ev: 3200, ac: 4000, cv: -800, sv: -800, cpi: 0.8, spi: 0.8, etc: 6000, eac: 10000, vac: -2000 });
    expect(noBaseline).toBe(false);
  });
  it('sums summaries from children and recomputes the ratios; only fixed costs up to the status date are actual', () => {
    const { byTask, project } = earnedValue(ev, er, { baseline, costs, actual, statusDate: '2026-12-04' });
    expect(byTask.get('b')).toMatchObject({ bac: 2000, pv: 1000, ev: 2000, ac: 1500 });
    expect(byTask.get('S')).toMatchObject({ bac: 10000, pv: 5000, ev: 5200, ac: 5500, spi: 1.04 });
    expect(byTask.get('S').cpi).toBeCloseTo(5200 / 5500);
    expect(project).toEqual(byTask.get('S'));
  });
  it('counts time logged on a summary issue or outside the plan in the actual cost, as the monthly chart does', () => {
    const logs = [{ issueId: 'a', accountId: 'boss', date: '2026-12-01', minutes: 60 }, { issueId: 'S', accountId: 'boss', date: '2026-12-01', minutes: 60 }, { issueId: 'elsewhere', accountId: 'boss', date: '2026-12-01', minutes: 60 }];
    const act = actualCosts(ev, logs, [boss]), { project } = earnedValue(ev, er, { baseline, costs, actual: act, statusDate: '2026-12-04' });
    const chart = monthly(ev, er, [boss], { actuals: logs, statusDate: '2026-12-04' }).reduce((s, m) => s + m.actual, 0);
    expect(project.ac).toBe(chart);
    expect(project.ac).toBe(act.byTask.get('project').cost + 1500);
  });
  it('falls back to the current plan without a baseline and handles no actuals', () => {
    const { byTask, noBaseline } = earnedValue(ev, er, { costs, statusDate: '2026-12-04' });
    expect(noBaseline).toBe(true);
    expect(byTask.get('a')).toMatchObject({ bac: 8000, pv: 4000, ev: 3200, ac: 0, cpi: null, etc: 4800, eac: 4800 });
  });
});

describe('monthly cash flow', () => {
  it('buckets planned cost by month across boundaries and adds months that only have actuals', () => {
    const logs = [{ issueId: 'a', accountId: 'acc-ana', date: MON, minutes: 60 }, { issueId: 'b', accountId: 'acc-ana', date: '2027-02-03', minutes: 120 }];
    expect(monthly(p, r, [ana, ivo], { actuals: logs, statusDate: '2026-12-15' })).toEqual([
      { month: '2026-11', labor: 880, fixed: 500, planned: 1380, actual: 580, cumulativePlanned: 1380, cumulativeActual: 580 },
      { month: '2026-12', labor: 2160, fixed: 0, planned: 2160, actual: 0, cumulativePlanned: 3540, cumulativeActual: 580 },
      { month: '2027-01', labor: 1440, fixed: 0, planned: 1440, actual: 0, cumulativePlanned: 4980, cumulativeActual: 580 },
      { month: '2027-02', labor: 0, fixed: 0, planned: 0, actual: 180, cumulativePlanned: 4980, cumulativeActual: 760 },
    ]);
  });
});

describe('cost alerts', () => {
  const m = (x) => ({ project: { bac: 8000, pv: 4000, ev: 3200, ac: 4000, cpi: 0.8, spi: 0.8, eac: 10000, ...x } });
  it('flags CPI, SPI, budget overrun, CPI-trend forecast and effort over estimate', () => {
    const pl = plan([{ id: 'S', budget: 9000 }, { id: 'a', parent: 'S', budget: 4000, name: 'Over', estimate: 600, spent: 700 }, { id: 'b', parent: 'S', name: 'Close', estimate: 600, spent: 650 }, { id: 'c', parent: 'S', spent: 60 }]);
    const alerts = costAlerts({ evm: m(), plan: pl });
    expect(alerts.map(a => a.severity)).toEqual(['medium', 'medium', 'high', 'medium', 'medium']);
    expect(alerts[0].text).toMatch(/Cost performance index is 0\.80/);
    expect(alerts[1].text).toMatch(/Schedule performance index/);
    expect(alerts[2].text).toMatch(/exceeds the budget 9000\.00/); // the child's 4000 is inside the parent's 9000
    expect(alerts[3].text).toMatch(/25% over its planned cost/);
    expect(alerts[4]).toMatchObject({ id: 'a', text: expect.stringMatching(/actual effort exceeds estimate/) });
  });
  it('rates CPI below 0.8 high, uses a passed budget and stays quiet when on track', () => {
    expect(costAlerts({ evm: m({ cpi: 0.7 }), budget: 20000 }).map(a => a.severity)).toEqual(['high', 'medium', 'medium']);
    expect(costAlerts({ evm: m({ cpi: 1, spi: 1, eac: 8000 }), budget: 8000, plan: plan([{ id: 'a' }]) })).toEqual([]);
  });
});

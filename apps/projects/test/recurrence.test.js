import { describe, it, expect } from 'vitest';
import { occurrences, recurringCommand } from '../src/scheduler/recurrence.js';
import { apply } from '../src/scheduler/commands.js';
import { schedule } from '../src/scheduler/schedule.js';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';

describe('occurrences', () => {
  it('repeats weekly on Monday and Thursday', () => {
    expect(occurrences({ start: '2026-11-30', every: 'week', weekdays: [4, 1], count: 5 })).toEqual(['2026-11-30', '2026-12-03', '2026-12-07', '2026-12-10', '2026-12-14']);
    // Starting on a Wednesday skips that week's Monday.
    expect(occurrences({ start: '2026-12-02', every: 'week', weekdays: [1, 4], count: 3 })).toEqual(['2026-12-03', '2026-12-07', '2026-12-10']);
    expect(occurrences({ start: '2026-12-02', every: 'week', interval: 2, count: 2 })).toEqual(['2026-12-02', '2026-12-16']);
  });

  it('clamps a monthly day to short months', () => {
    expect(occurrences({ start: '2027-01-31', every: 'month', count: 4 })).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(occurrences({ start: '2028-01-15', every: 'month', dayOfMonth: 31, count: 2 })).toEqual(['2028-01-31', '2028-02-29']);
    expect(occurrences({ start: '2026-11-30', every: 'month', interval: 3, count: 2 })).toEqual(['2026-11-30', '2027-02-28']);
  });

  it('stops at until or count, whichever comes first, and at 200', () => {
    expect(occurrences({ start: '2026-11-30', every: 'day', interval: 2, until: '2026-12-06' })).toEqual(['2026-11-30', '2026-12-02', '2026-12-04', '2026-12-06']);
    expect(occurrences({ start: '2026-11-30', every: 'day', count: 2, until: '2026-12-31' })).toEqual(['2026-11-30', '2026-12-01']);
    expect(occurrences({ start: '2026-11-30', every: 'day', count: 10, until: '2026-12-01' })).toHaveLength(2);
    expect(occurrences({ start: '2026-11-30', every: 'day', until: '2030-01-01' })).toHaveLength(200);
    expect(() => occurrences({ start: '2026-11-30', every: 'day' })).toThrow(/count|end date/);
    expect(() => occurrences({ start: '30/11/2026', every: 'day', count: 1 })).toThrow();
    expect(() => occurrences({ start: '2026-11-30', every: 'week', weekdays: [7], count: 1 })).toThrow();
  });
});

describe('recurringCommand', () => {
  it('adds a summary with one constrained child per date, applies, schedules and undoes', () => {
    const plan = { projectStart: '2026-11-30', calendar: DEFAULT_CALENDAR, tasks: [{ id: 'a', name: 'A', parent: null, order: 0, duration: 480 }], links: [] };
    const dates = occurrences({ start: '2026-11-30', every: 'week', weekdays: [1, 4], count: 3 });
    const cmd = recurringCommand({ name: 'Standup', duration: 60, dates, order: 1 }, 'new:r1');
    expect(cmd.cmds).toHaveLength(4);
    const { plan: next, undo } = apply(plan, cmd);
    const r = schedule(next);
    expect(r.byId.get('new:r1:s')).toMatchObject({ summary: true, startDate: '2026-11-30', finishDate: '2026-12-07' });
    expect(dates.map((d, i) => r.byId.get('new:r1:' + i).startDate)).toEqual(dates);
    expect(next.tasks.find(t => t.id === 'new:r1:2')).toMatchObject({ name: 'Standup 3', parent: 'new:r1:s', order: 2 });
    expect(apply(next, undo).plan.tasks).toEqual(plan.tasks);
  });
});

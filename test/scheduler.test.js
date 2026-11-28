import { describe, it, expect } from 'vitest';
import { createCalendar, DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';
import { schedule, outline } from '../src/scheduler/schedule.js';

const D = 480; // one working day in minutes
const MON = '2026-11-30';
const plan = (tasks, links = [], extra = {}) => ({ projectStart: MON, calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, ...t })), links, ...extra });
const dates = (res, id) => { const r = res.byId.get(id); return [r.startDate, r.finishDate]; };

describe('calendar', () => {
  const cal = createCalendar({ ...DEFAULT_CALENDAR, holidays: ['2026-12-25'] }, MON);
  it('counts five working days Monday to Friday, skipping the weekend', () => {
    expect(cal.finishDateOf(cal.toWork(MON) + 5 * D)).toBe('2026-12-04');
    expect(cal.dateOf(cal.toWork(MON) + 5 * D)).toBe('2026-12-07'); // the next start is Monday
    expect(cal.toWork('2026-12-05')).toBe(cal.toWork('2026-12-07')); // Saturday starts on Monday
  });
  it('skips holidays and handles dates before the epoch', () => {
    expect(cal.finishDateOf(cal.toWork('2026-12-24') + 2 * D)).toBe('2026-12-28');
    expect(cal.dateOf(-D)).toBe('2026-11-27');
    expect(cal.toWork('2026-11-27')).toBe(-D);
  });
  it('supports a short Friday and converts wall-clock times', () => {
    const c = createCalendar({ ...DEFAULT_CALENDAR, week: [0, 480, 480, 480, 480, 360, 0] }, MON);
    expect(c.toWork('2026-12-07') - c.toWork('2026-11-30')).toBe(4 * 480 + 360);
    expect(c.timeOf(c.toWork(MON) + 120)).toEqual({ date: MON, minute: 540 + 120 });
    expect(c.fromTime(MON, 540 + 120)).toBe(120);
    expect(c.timeOf(D, true)).toEqual({ date: MON, minute: 540 + 480 });
  });
});

describe('schedule', () => {
  it('chains finish-to-start links', () => {
    const r = schedule(plan([{ id: 'a' }, { id: 'b', duration: 2 * D }, { id: 'c' }], [{ from: 'a', to: 'b', type: 'FS' }, { from: 'b', to: 'c', type: 'FS' }]));
    expect(dates(r, 'a')).toEqual([MON, MON]);
    expect(dates(r, 'b')).toEqual(['2026-12-01', '2026-12-02']);
    expect(dates(r, 'c')).toEqual(['2026-12-03', '2026-12-03']);
    expect(r.finishDate).toBe('2026-12-03');
  });

  it('handles SS, FF and SF with positive and negative lag', () => {
    const t = [{ id: 'a', duration: 3 * D }, { id: 'b', duration: 2 * D }];
    expect(dates(schedule(plan(t, [{ from: 'a', to: 'b', type: 'SS', lag: D }])), 'b')).toEqual(['2026-12-01', '2026-12-02']);
    expect(dates(schedule(plan(t, [{ from: 'a', to: 'b', type: 'FF', lag: D }])), 'b')).toEqual(['2026-12-02', '2026-12-03']);
    expect(dates(schedule(plan([{ id: 'a', duration: D }, { id: 'b', duration: D, snet: '2026-12-07' }, { id: 'c', duration: 2 * D }], [{ from: 'b', to: 'c', type: 'SF' }])), 'c')).toEqual(['2026-12-03', '2026-12-04']);
    expect(dates(schedule(plan(t, [{ from: 'a', to: 'b', type: 'FS', lag: -D }])), 'b')).toEqual(['2026-12-02', '2026-12-03']);
    // Lag never pulls a task before the project start.
    expect(dates(schedule(plan(t, [{ from: 'a', to: 'b', type: 'SS', lag: -5 * D }])), 'b')).toEqual([MON, '2026-12-01']);
  });

  it('puts a milestone on the day its predecessor finishes', () => {
    const r = schedule(plan([{ id: 'a', duration: 5 * D }, { id: 'm', milestone: true }], [{ from: 'a', to: 'm', type: 'FS' }]));
    expect(dates(r, 'm')).toEqual(['2026-12-04', '2026-12-04']);
    expect(dates(schedule(plan([{ id: 'm', milestone: true }])), 'm')).toEqual([MON, MON]);
  });

  it('computes total and free slack and the critical path on a diamond', () => {
    // a → b (3d) → d, a → c (1d) → d
    const r = schedule(plan([{ id: 'a' }, { id: 'b', duration: 3 * D }, { id: 'c' }, { id: 'd' }],
      [{ from: 'a', to: 'b', type: 'FS' }, { from: 'a', to: 'c', type: 'FS' }, { from: 'b', to: 'd', type: 'FS' }, { from: 'c', to: 'd', type: 'FS' }]));
    expect(['a', 'b', 'd'].every(id => r.byId.get(id).critical)).toBe(true);
    expect(r.byId.get('c')).toMatchObject({ critical: false, ts: 2 * D, fs: 2 * D });
  });

  it('keeps manual dates and warns when a link is violated', () => {
    const r = schedule(plan([{ id: 'a', duration: 3 * D }, { id: 'b', mode: 'manual', start: '2026-12-01' }], [{ from: 'a', to: 'b', type: 'FS' }]));
    expect(dates(r, 'b')).toEqual(['2026-12-01', '2026-12-01']);
    expect(r.byId.get('b').warnings[0]).toMatch(/Manually scheduled/);
  });

  it('honours start-no-earlier-than dates and deadlines', () => {
    const r = schedule(plan([{ id: 'a', snet: '2026-12-02' }, { id: 'b', duration: 3 * D, deadline: '2026-12-01' }]));
    expect(dates(r, 'a')).toEqual(['2026-12-02', '2026-12-02']);
    expect(r.byId.get('b').ts).toBe(-D);
    expect(r.byId.get('b').critical).toBe(true);
    expect(r.byId.get('b').warnings[0]).toMatch(/after its deadline/);
  });

  it('reports and breaks a circular dependency instead of failing', () => {
    const r = schedule(plan([{ id: 'a', key: 'P-1', name: 'A' }, { id: 'b', key: 'P-2', name: 'B' }, { id: 'c', key: 'P-3', name: 'C' }],
      [{ from: 'a', to: 'b', type: 'FS' }, { from: 'b', to: 'c', type: 'FS' }, { from: 'c', to: 'a', type: 'FS' }]));
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/Circular dependency P-1 A → P-2 B → P-3 C → P-1 A/);
    expect(r.byId.size).toBe(3);
  });

  it('rolls summary tasks up from their children and ignores links to summaries', () => {
    const r = schedule(plan([{ id: 's' }, { id: 'a', parent: 's' }, { id: 'b', parent: 's', duration: 2 * D }, { id: 'x' }],
      [{ from: 'a', to: 'b', type: 'FS' }, { from: 'x', to: 's', type: 'FS' }]));
    expect(r.byId.get('s')).toMatchObject({ summary: true, startDate: MON, finishDate: '2026-12-02', critical: true });
    expect(r.byId.get('s').warnings[0]).toMatch(/summary/);
    expect(outline(plan([{ id: 's' }, { id: 'a', parent: 's' }]).tasks).map(o => o.wbs)).toEqual(['1', '1.1']);
  });

  it('flags overdue work that is not done', () => {
    const r = schedule(plan([{ id: 'a' }, { id: 'b', done: true }]), { today: '2026-12-10' });
    expect(r.byId.get('a').warnings[0]).toMatch(/Overdue/);
    expect(r.byId.get('b').warnings).toEqual([]);
  });

  it('schedules 5,000 linked tasks quickly', () => {
    const n = 5000, tasks = Array.from({ length: n }, (_, i) => ({ id: 't' + i })), links = tasks.slice(1).map((t, i) => ({ from: 't' + Math.floor(i / 2), to: t.id, type: 'FS' }));
    const t0 = performance.now(), r = schedule(plan(tasks, links));
    expect(r.byId.size).toBe(n);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

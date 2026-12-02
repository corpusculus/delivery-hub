import { describe, it, expect } from 'vitest';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';
import { schedule } from '../src/scheduler/schedule.js';
import { resourceLoad, overallocations, level, recommend, absenceMap, bucketLoad, rateOn, publishedLoad, availability, takenDuring } from '../src/scheduler/resources.js';
import { effortPatch, workOf } from '../src/scheduler/effort.js';
import { apply } from '../src/scheduler/commands.js';

const D = 480, MON = '2026-11-30';
const plan = (tasks, links = [], extra = {}) => ({ projectStart: MON, calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, ...t })), links, ...extra });
const dates = (r, id) => [r.byId.get(id).startDate, r.byId.get(id).finishDate];
const ana = { id: 'ana', name: 'Ana', role: 'Engineer', units: 100, skills: [{ skill: 'SCADA', level: 4 }], rates: [{ from: '2026-01-01', rate: 80 }, { from: '2027-01-01', rate: 90 }], absences: [] };
const ivo = { id: 'ivo', name: 'Ivo', role: 'Engineer', units: 100, skills: [{ skill: 'SCADA', level: 2 }], rates: [{ from: '2026-01-01', rate: 60 }], absences: [] };

describe('constraints', () => {
  const c = (type, date) => ({ constraint: { type, date } });
  it('pins must-start/finish dates and reports link conflicts', () => {
    const r = schedule(plan([{ id: 'a', duration: 3 * D }, { id: 'b', ...c('MSO', '2026-12-01') }, { id: 'f', ...c('MFO', '2026-12-04'), duration: 2 * D }], [{ from: 'a', to: 'b', type: 'FS' }]));
    expect(dates(r, 'b')).toEqual(['2026-12-01', '2026-12-01']);
    expect(r.byId.get('b').warnings[0]).toMatch(/conflicts with its predecessors/);
    expect(dates(r, 'f')).toEqual(['2026-12-03', '2026-12-04']);
  });
  it('applies FNET, SNLT and FNLT, giving negative slack and a warning when missed', () => {
    const r = schedule(plan([{ id: 'a', ...c('FNET', '2026-12-03') }, { id: 'b', duration: 3 * D, ...c('FNLT', '2026-12-01') }, { id: 'p', duration: 2 * D }, { id: 's', ...c('SNLT', '2026-12-01') }], [{ from: 'p', to: 's', type: 'FS' }]));
    expect(dates(r, 'a')).toEqual(['2026-12-03', '2026-12-03']);
    expect(r.byId.get('b')).toMatchObject({ ts: -D, critical: true });
    expect(r.byId.get('b').warnings[0]).toMatch(/finish no later than/);
    expect(r.byId.get('s').warnings[0]).toMatch(/start no later than/);
  });
  it('places ALAP tasks as late as their successors allow', () => {
    const r = schedule(plan([{ id: 'a', ...c('ALAP') }, { id: 'b', duration: 4 * D }, { id: 'm', milestone: true }], [{ from: 'a', to: 'm', type: 'FS' }, { from: 'b', to: 'm', type: 'FS' }]));
    expect(dates(r, 'a')).toEqual(['2026-12-03', '2026-12-03']);
  });
  it('schedules back from a finish date', () => {
    const r = schedule(plan([{ id: 'a', duration: 2 * D }, { id: 'b' }], [{ from: 'a', to: 'b', type: 'FS' }], { scheduleFrom: 'finish', projectFinish: '2026-12-11' }));
    expect(dates(r, 'a')).toEqual(['2026-12-09', '2026-12-10']);
    expect(dates(r, 'b')).toEqual(['2026-12-11', '2026-12-11']);
  });
});

describe('effort and calendars', () => {
  it('stretches a task over days when everyone assigned is absent, and adds split pauses', () => {
    const absences = absenceMap([{ ...ana, absences: [{ from: '2026-12-01', to: '2026-12-02' }] }]);
    const r = schedule(plan([{ id: 'a', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }] }, { id: 's', duration: 2 * D, splits: [{ at: D, gap: 2 * D }] }]), { absences });
    expect(dates(r, 'a')).toEqual([MON, '2026-12-03']);
    expect(dates(r, 's')).toEqual([MON, '2026-12-03']);
  });
  it('keeps work = duration × units by task type', () => {
    const t = { duration: 10 * D, assignments: [{ resource: 'ana', units: 100 }], work: 10 * D };
    expect(effortPatch(t, 'duration', 5 * D)).toEqual({ duration: 5 * D, work: 5 * D });
    expect(effortPatch({ ...t, taskType: 'fixed-work' }, 'duration', 5 * D).assignments[0].units).toBe(200);
    expect(effortPatch({ ...t, effortDriven: true }, 'assignments', [{ resource: 'ana', units: 100 }, { resource: 'ivo', units: 100 }])).toMatchObject({ duration: 5 * D, work: 10 * D });
    expect(effortPatch({ ...t, taskType: 'fixed-duration' }, 'work', 20 * D).assignments[0].units).toBe(200);
    expect(workOf({ duration: 2 * D, assignments: [{ units: 50 }] })).toBe(D);
  });
  it('validates and undoes patches', () => {
    const p = plan([{ id: 'a' }]);
    const { plan: next, undo } = apply(p, { kind: 'patch', id: 'a', patch: { duration: 2 * D, assignments: [{ resource: 'ana', units: 50, role: 'primary' }] } });
    expect(apply(next, undo).plan.tasks[0]).toEqual(p.tasks[0]);
    expect(() => apply(p, { kind: 'patch', id: 'a', patch: { constraint: { type: 'MSO' } } })).toThrow(/date/);
    expect(() => apply(p, { kind: 'patch', id: 'a', patch: { assignments: [{ resource: 'a', units: 50 }, { resource: 'a', units: 50 }] } })).toThrow(/once/);
  });
});

describe('resources', () => {
  const two = plan([{ id: 'a', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }] }, { id: 'b', duration: 2 * D, priority: 800, assignments: [{ resource: 'ana', units: 100 }] }]);
  it('finds overallocation from parallel work', () => {
    const r = schedule(two), load = resourceLoad(two, r, [ana]);
    expect(load.rows.get('ana').demand).toEqual([960, 960]);
    expect(overallocations(load)).toEqual([{ resource: 'ana', from: MON, to: '2026-12-01', peak: 200 }]);
    expect(bucketLoad(load, 'week').rows.get('ana').demand[0]).toBe(4 * D);
  });
  it('levels by delaying the lower-priority task and keeps links', () => {
    const p = { ...two, tasks: [...two.tasks, { id: 'c', duration: D, order: 9 }], links: [{ from: 'a', to: 'c', type: 'FS' }] };
    const { delays, unresolved } = level(p, [ana]);
    expect([...delays]).toEqual([['a', 2 * D]]);
    expect(unresolved).toEqual([]);
    const leveled = { ...p, tasks: p.tasks.map(t => ({ ...t, levelDelay: delays.get(t.id) ?? 0 })) }, r = schedule(leveled);
    expect(dates(r, 'a')).toEqual(['2026-12-02', '2026-12-03']);
    expect(dates(r, 'c')).toEqual(['2026-12-04', '2026-12-04']);
    expect(overallocations(resourceLoad(leveled, r, [ana]))).toEqual([]);
  });
  it('at equal priority and start, delays the task with slack, not the critical one', () => {
    // a (critical, c follows it) and b (3 days of slack) both need Ana on the first two days.
    const p = plan([{ id: 'a', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }] }, { id: 'b', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }] }, { id: 'c', duration: 3 * D }],
      [{ from: 'a', to: 'c', type: 'FS' }]);
    const { delays } = level(p, [ana]);
    expect([...delays]).toEqual([['b', 2 * D]]);
    expect(schedule({ ...p, tasks: p.tasks.map(t => ({ ...t, levelDelay: delays.get(t.id) ?? 0 })) }).finish).toBe(schedule(p).finish);
  });
  it('levels a plan whose links loop, without the link that closes the loop', () => {
    const p = plan([{ id: 'a', assignments: [{ resource: 'ana', units: 100 }] }, { id: 'b' }, { id: 'c' }, { id: 'd', assignments: [{ resource: 'ana', units: 100 }] }],
      [{ from: 'a', to: 'b', type: 'FS' }, { from: 'b', to: 'a', type: 'FS' }, { from: 'b', to: 'c', type: 'FS' }]);
    expect(level(p, [ana]).delays.size).toBe(1); // a and d clash on the first day
  });
  it('reports clashes it may not move', () => {
    const p = { ...two, tasks: two.tasks.map(t => ({ ...t, mode: 'manual', start: MON })) };
    expect(level(p, [ana]).unresolved.length).toBe(2);
  });
  it('uses effective-dated rates and recommends by skill, availability and cost', () => {
    expect([rateOn(ana, '2026-12-31'), rateOn(ana, '2027-01-01')]).toEqual([80, 90]);
    const r = schedule(two), load = resourceLoad(two, r, [ana, ivo]);
    const recs = recommend([ana, ivo], load, { from: MON, to: '2026-12-01' }, { skill: 'SCADA' });
    expect(recs.map(x => x.resource)).toEqual(['ivo', 'ana']); // Ana is booked twice over
  });
});

describe('people shared with other projects', () => {
  const one = plan([{ id: 'a', duration: 2 * D, assignments: [{ resource: 'ana', units: 100 }] }]);
  const cal = schedule(one).cal, FRI = '2026-12-04';
  it('publishes runs of equal load per person, across weekends', () => {
    const p = plan([{ id: 'a', duration: 7 * D, assignments: [{ resource: 'ana', units: 50 }] }, { id: 'x', external: true, mode: 'manual', start: MON, duration: D, assignments: [{ resource: 'ivo', units: 100 }] }]);
    expect(publishedLoad(p, schedule(p))).toEqual({ ana: [[MON, '2026-12-08', 240]] });
    expect(publishedLoad(p, schedule(p), '2026-12-07')).toEqual({ ana: [['2026-12-07', '2026-12-08', 240]] });
  });
  it('takes the larger of planned and approved booked time per other project; own bookings set the share', () => {
    const loads = [{ key: 'SCADA', runs: { ana: [[MON, FRI, 240]], gen: [[MON, FRI, 480]] } }];
    const booking = (project, units, status = 'approved') => ({ resource: 'ana', project, from: MON, to: '2026-12-01', units, status });
    const cap = opts => resourceLoad(one, schedule(one), [ana, { id: 'gen', generic: true }], availability(cal, opts)).rows;
    expect(cap({ loads, own: 'ADMS' }).get('ana').capacity).toEqual([240, 240]);
    expect(cap({ loads, own: 'ADMS' }).get('ana').elsewhere).toEqual([240, 240]);
    expect(cap({ loads, own: 'ADMS' }).get('gen').capacity).toEqual([480, 480]); // placeholders are not one person
    expect(cap({ loads, own: 'ADMS', bookings: [booking('SCADA', 75)] }).get('ana').capacity).toEqual([120, 120]);
    expect(cap({ loads, own: 'ADMS', bookings: [booking('SCADA', 75, 'requested'), booking('OTHER', 25)] }).get('ana').capacity).toEqual([120, 120]);
    expect(cap({ loads, own: 'ADMS', bookings: [booking('ADMS', 50)] }).get('ana').capacity).toEqual([240, 240]);
  });
  it('tells an approver how much of the person other projects already take', () => {
    const b = { id: 'b1', resource: 'ana', project: 'ADMS', from: MON, to: FRI, units: 50, status: 'requested' };
    const loads = [{ key: 'SCU', runs: { ana: [[MON, '2026-12-01', 240]] } }, { key: 'ADMS', runs: { ana: [[MON, FRI, 480]] } }];
    expect(takenDuring(cal, b, { loads, bookings: [b] })).toBe(50); // ADMS's own plan does not count against its booking
    expect(takenDuring(cal, b, { loads, bookings: [b, { ...b, id: 'b2', project: 'OPS', units: 75, status: 'approved' }] })).toBe(125); // Monday: SCU 50% + OPS 75%
  });
  it('levels around time other projects take', () => {
    const opts = availability(cal, { loads: [{ key: 'SCADA', runs: { ana: [[MON, '2026-12-01', 480]] } }], own: 'ADMS' });
    expect([...level(one, [ana], opts).delays]).toEqual([['a', 2 * D]]);
    expect(overallocations(resourceLoad(one, schedule(one), [ana], opts))).toHaveLength(1);
  });
});

// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { parseMspdi, toMspdi, durationMinutes } from '../src/io/mspdi.js';
import { toCsv, parseCsv, parseRecords } from '../src/io/csv.js';
import { importCommand, backupOf, restoreCommand } from '../src/io/outline.js';
import { apply } from '../src/scheduler/commands.js';
import { schedule, outline } from '../src/scheduler/schedule.js';
import { toPlan } from '../src/jira-map.js';
import { demoJira, demoSettings } from '../src/demo.js';

const demoPlan = () => {
  const data = demoJira(), settings = demoSettings();
  const issues = data.issues.map(i => ({ ...i, fields: { ...i.fields, issuelinks: data.links.filter(l => l.from === i.id).map(l => ({ id: l.id, type: { name: 'Blocks' }, outwardIssue: { id: l.to } })) } }));
  return { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan(issues, settings) };
};
const empty = plan => ({ ...plan, tasks: [], links: [] });
/** Names in outline order with depth, duration, finish date and predecessors by name: what must survive a round trip. */
const shape = plan => {
  const r = schedule(plan), name = id => plan.tasks.find(t => t.id === id).name;
  return outline(plan.tasks).map(o => [o.depth, o.task.name, o.summary ? null : o.task.duration, r.byId.get(o.task.id).finishDate,
    plan.links.filter(l => l.to === o.task.id).map(l => name(l.from) + ' ' + l.type + ' ' + l.lag).sort()]);
};

const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<Project xmlns="http://schemas.microsoft.com/project"><Title>Substation upgrade</Title><StartDate>2026-11-30T08:00:00</StartDate><MinutesPerDay>480</MinutesPerDay><CalendarUID>1</CalendarUID>
<Calendars><Calendar><UID>1</UID><Name>Standard</Name><WeekDays>
<WeekDay><DayType>1</DayType><DayWorking>0</DayWorking></WeekDay>
<WeekDay><DayType>2</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
<WeekDay><DayType>3</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
<WeekDay><DayType>7</DayType><DayWorking>0</DayWorking></WeekDay></WeekDays>
<Exceptions><Exception><TimePeriod><FromDate>2026-12-24T00:00:00</FromDate><ToDate>2026-12-25T23:59:00</ToDate></TimePeriod><DayWorking>0</DayWorking></Exception></Exceptions></Calendar></Calendars>
<Tasks>
<Task><UID>0</UID><ID>0</ID><Name>Substation upgrade</Name><OutlineLevel>0</OutlineLevel></Task>
<Task><UID>1</UID><ID>1</ID><Name>Engineering</Name><OutlineLevel>1</OutlineLevel><Summary>1</Summary><Duration>PT80H0M0S</Duration></Task>
<Task><UID>2</UID><ID>2</ID><Name>Protection study</Name><OutlineLevel>2</OutlineLevel><Duration>PT40H0M0S</Duration><ConstraintType>4</ConstraintType><ConstraintDate>2026-12-01T08:00:00</ConstraintDate></Task>
<Task><UID>3</UID><ID>3</ID><Name>Relay settings</Name><OutlineLevel>2</OutlineLevel><Duration>PT16H0M0S</Duration><PredecessorLink><PredecessorUID>2</PredecessorUID><Type>3</Type><LinkLag>4800</LinkLag><LagFormat>7</LagFormat></PredecessorLink></Task>
<Task><UID>4</UID><ID>4</ID><Name>Design frozen</Name><OutlineLevel>1</OutlineLevel><Milestone>1</Milestone><Duration>PT0H0M0S</Duration><Deadline>2026-12-18T17:00:00</Deadline><ConstraintType>7</ConstraintType>
<PredecessorLink><PredecessorUID>3</PredecessorUID><Type>1</Type></PredecessorLink><PredecessorLink><PredecessorUID>1</PredecessorUID><Type>1</Type></PredecessorLink></Task>
</Tasks><Resources><Resource><UID>1</UID><Name>Engineer</Name></Resource></Resources></Project>`;

describe('MS Project XML', () => {
  it('reads durations', () => {
    expect(durationMinutes('PT40H0M0S')).toBe(2400);
    expect(durationMinutes('P1DT4H30M0S')).toBe(480 + 270);
    expect(durationMinutes('nonsense')).toBe(0);
  });

  it('parses tasks, outline, links, calendar and reports what it skipped', () => {
    const p = parseMspdi(FIXTURE);
    expect(p.name).toBe('Substation upgrade');
    expect(p.tasks.map(t => [t.ref, t.level, t.name, t.duration])).toEqual([['1', 1, 'Engineering', 4800], ['2', 2, 'Protection study', 2400], ['3', 2, 'Relay settings', 960], ['4', 1, 'Design frozen', 0]]);
    expect(p.tasks[1].snet).toBe('2026-12-01');
    expect(p.tasks[3]).toMatchObject({ milestone: true, deadline: '2026-12-18' });
    expect(p.links).toEqual([{ from: '2', to: '3', type: 'SS', lag: 480 }, { from: '3', to: '4', type: 'FS', lag: 0 }, { from: '1', to: '4', type: 'FS', lag: 0 }]);
    expect(p.calendar).toEqual({ week: [0, 480, 540, 0, 0, 0, 0], dayStart: 480, dayMinutes: 480, holidays: ['2026-12-24', '2026-12-25'] });
    expect(p.skipped).toEqual(['1 × "Finish no later than" constraints', '1 × resources and assignments (not planned yet)']);
  });

  it('imports into the plan as new tasks, dropping links to summaries', () => {
    const plan = { projectStart: '2026-11-30', calendar: demoSettings().calendar, tasks: [], links: [] };
    const { cmd, count, dropped } = importCommand(parseMspdi(FIXTURE), plan), next = apply(plan, cmd).plan;
    expect(count).toBe(4); expect(dropped).toBe(1);
    const r = schedule(next), id = name => next.tasks.find(t => t.name === name).id;
    expect(r.byId.get(id('Protection study')).startDate).toBe('2026-12-01');
    expect(r.byId.get(id('Relay settings')).startDate).toBe('2026-12-02');
    expect(r.byId.get(id('Engineering')).summary).toBe(true);
  });

  it('round-trips the demo plan', () => {
    const plan = demoPlan(), xml = toMspdi(plan, schedule(plan), 'ADMS');
    const back = apply(empty(plan), importCommand(parseMspdi(xml), empty(plan)).cmd).plan;
    expect(shape(back)).toEqual(shape(plan));
    expect(parseMspdi(xml).calendar).toEqual(plan.calendar);
  });

  it('refuses files that are not MS Project XML', () => {
    expect(() => parseMspdi('<html></html>')).toThrow(/Microsoft Project XML/);
  });
});

describe('CSV', () => {
  it('round-trips the demo plan', () => {
    const plan = demoPlan(), csv = toCsv(plan, schedule(plan));
    expect(csv.startsWith('﻿ID,WBS')).toBe(true);
    const back = apply(empty(plan), importCommand(parseCsv(csv), empty(plan)).cmd).plan;
    expect(shape(back)).toEqual(shape(plan));
  });
  it('reads quoted cells, semicolons and guards against formulas', () => {
    expect(parseRecords('Name;Duration (days)\n"Say ""hi""; then go";2\n')).toEqual([['Name', 'Duration (days)'], ['Say "hi"; then go', '2']]);
    const plan = { projectStart: '2026-11-30', calendar: demoSettings().calendar, tasks: [{ id: '1', name: '=HYPERLINK("x")', duration: 480 }], links: [] };
    const csv = toCsv(plan, schedule(plan));
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(parseCsv(csv).tasks[0].name).toBe('=HYPERLINK("x")');
  });
  it('needs a Name column', () => {
    expect(() => parseCsv('Task,Days\na,1')).toThrow(/Name/);
  });
});

describe('JSON backup', () => {
  it('restores the plan onto the same issues', () => {
    const plan = demoPlan(), backup = JSON.parse(JSON.stringify(backupOf(plan, demoSettings())));
    let changed = plan;
    for (const l of plan.links.slice(0, 3)) changed = apply(changed, { kind: 'unlink', from: l.from, to: l.to }).plan;
    changed = apply(changed, { kind: 'set', id: plan.tasks[5].id, field: 'duration', value: 99 }).plan;
    const { cmd, matched, missing } = restoreCommand(backup, changed);
    expect([matched, missing]).toEqual([plan.tasks.length, 0]);
    expect(shape(apply(changed, cmd).plan)).toEqual(shape(plan));
  });
});

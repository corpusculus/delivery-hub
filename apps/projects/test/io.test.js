// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { parseMspdi, toMspdi, durationMinutes } from '../src/io/mspdi.js';
import { toCsv, parseCsv, parseRecords } from '../src/io/csv.js';
import { importCommand, updateCommand, backupOf, restoreCommand, mapPeople, autoMap, reviewedUpdate, suggestedIssueKeys } from '../src/io/outline.js';
import { apply } from '../src/scheduler/commands.js';
import { schedule, outline } from '../src/scheduler/schedule.js';
import { toPlan } from '../src/jira-map.js';
import { demoJira, demoSettings, demoOutline } from '../src/demo.js';
import { checkResource } from '../src/org.js';

/** A file's people matched back to the plan's resources by name, as the planner prefills them. */
const matched = (parsed, plan) => mapPeople(parsed, autoMap(parsed.people, [...new Set(plan.tasks.flatMap(t => (t.assignments ?? []).map(a => a.resource)))].map(id => ({ id, name: id }))));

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
  it('leaves other projects\' tasks out of the export', () => {
    const plan = demoPlan();
    plan.tasks.push({ id: '9', key: 'EXT-1', name: 'Elsewhere', external: true, parent: null, order: 1e9, mode: 'manual', start: plan.projectStart, duration: 480 });
    expect(toMspdi(plan, schedule(plan))).not.toContain('Elsewhere');
  });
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
    expect(p.tasks[3].constraint).toBeUndefined();
    expect(p.skipped).toEqual(['1 × "Finish no later than" constraints without a date: the file gives no date to hold the task to']);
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

  it('imports constraints, task types, work, priority, costs, people and the baseline, and says why the rest is left out', () => {
    const xml = `<Project xmlns="http://schemas.microsoft.com/project"><Title>P</Title><MinutesPerDay>480</MinutesPerDay><Tasks>
<Task><UID>1</UID><Name>Phase</Name><OutlineLevel>1</OutlineLevel><FixedCost>5000</FixedCost></Task>
<Task><UID>2</UID><Name>Build</Name><OutlineLevel>2</OutlineLevel><Type>2</Type><EffortDriven>1</EffortDriven><Priority>800</Priority><Duration>PT16H0M0S</Duration><Work>PT24H0M0S</Work>
<FixedCost>150000</FixedCost><ConstraintType>7</ConstraintType><ConstraintDate>2026-12-20T17:00:00</ConstraintDate><Notes>n</Notes>
<Baseline><Number>0</Number><Start>2026-12-01T08:00:00</Start><Finish>2026-12-02T17:00:00</Finish><Duration>PT16H0M0S</Duration><Cost>200000</Cost></Baseline><Baseline><Number>1</Number></Baseline></Task>
<Task><UID>3</UID><Name>Wait</Name><OutlineLevel>2</OutlineLevel><ConstraintType>1</ConstraintType><ConstraintDate>2026-12-01T08:00:00</ConstraintDate></Task></Tasks>
<Resources><Resource><UID>1</UID><Name>ana kovač</Name><Type>1</Type><StandardRate>50</StandardRate></Resource><Resource><UID>2</UID><Name>Contractor</Name><Type>1</Type></Resource>
<Resource><UID>3</UID><Name>Cable</Name><Type>0</Type></Resource><Resource><UID>4</UID><Name>Travel</Name><Type>2</Type></Resource></Resources><Assignments>
<Assignment><TaskUID>2</TaskUID><ResourceUID>1</ResourceUID><Units>1.5</Units></Assignment><Assignment><TaskUID>2</TaskUID><ResourceUID>2</ResourceUID><Units>1</Units></Assignment>
<Assignment><TaskUID>2</TaskUID><ResourceUID>3</ResourceUID><Cost>30000</Cost></Assignment><Assignment><TaskUID>2</TaskUID><ResourceUID>4</ResourceUID><Cost>10000</Cost></Assignment>
<Assignment><TaskUID>1</TaskUID><ResourceUID>1</ResourceUID><Units>1</Units></Assignment><Assignment><TaskUID>2</TaskUID><ResourceUID>-65535</ResourceUID></Assignment></Assignments></Project>`;
    const p = parseMspdi(xml), [phase, build, wait] = p.tasks;
    // People stay names until the planner matches them; the most units make the primary.
    expect(build).toMatchObject({ taskType: 'fixed-work', effortDriven: true, priority: 800, work: 1440, constraint: { type: 'FNLT', date: '2026-12-20' },
      assignments: [{ resource: 'file:ana kovač', units: 150, role: 'primary' }, { resource: 'file:Contractor', units: 100, role: 'contributor' }],
      costs: [{ name: 'Fixed cost', amount: 1500, kind: 'fixed' }, { name: 'Cable', amount: 300, kind: 'material' }, { name: 'Travel', amount: 100, kind: 'fixed' }] });
    expect(p.people).toEqual(['ana kovač', 'Contractor']);
    expect(wait.constraint).toEqual({ type: 'ALAP' });
    expect(phase.costs).toBeUndefined(); expect(phase.assignments).toBeUndefined();
    // Notes and everyone on the task (summaries too) are kept in the description.
    expect(build.description).toBe('n\n\nFrom Microsoft Project:\n- People: ana kovač 150%, Contractor 100%');
    expect(phase.description).toBe('From Microsoft Project:\n- People: ana kovač 100%');
    expect(p.baseline).toEqual([{ ref: '2', start: '2026-12-01', finish: '2026-12-02', duration: 960, cost: 2000 }]);
    expect(p.skipped).toEqual(expect.arrayContaining([
      expect.stringMatching(/^1 × baselines 1 to 10/), expect.stringMatching(/^1 × assignments on summary tasks/), expect.stringMatching(/^1 × fixed costs on summary tasks/)]));
    expect(p.skipped.join()).not.toMatch(/notes|resource directory|rates/);
    // The planner's choice of people; Contractor is left for later.
    const mapped = mapPeople(p, { 'ana kovač': 'r-ana' });
    expect(mapped.tasks[1].assignments).toEqual([{ resource: 'r-ana', units: 150, role: 'primary' }, { resource: 'file:Contractor', units: 100, role: 'contributor' }]);
    // Everything the plan accepts goes through its own validation.
    const plan = { projectStart: '2026-11-30', calendar: demoSettings().calendar, tasks: [], links: [] };
    const { cmd, ids } = importCommand(mapped, plan), next = apply(plan, cmd).plan;
    expect(next.tasks.find(t => t.id === ids.get('2'))).toMatchObject({ work: 1440, assignments: [{ resource: 'r-ana', units: 150 }, { resource: 'file:Contractor', units: 100 }], description: build.description });
    // And comes back out of the export, placeholders by their name.
    const again = parseMspdi(toMspdi(next, schedule(next), 'P', [{ id: 'r-ana', name: 'Ana Kovač' }])).tasks;
    expect(again[1]).toMatchObject({ taskType: 'fixed-work', priority: 800, work: 1440, constraint: { type: 'FNLT', date: '2026-12-20' }, assignments: [{ resource: 'file:Ana Kovač', units: 150 }, { resource: 'file:Contractor', units: 100 }], costs: [{ amount: 1900 }] });
    expect(again[2].constraint).toEqual({ type: 'ALAP' });
  });

  it('matches the file\'s people: earlier choices first, then the same name, then an id; merges two names given one person', () => {
    const people = [{ id: 'u1', name: 'Ana Horvat' }, { id: 'u2', name: 'Marko Babić' }];
    expect(autoMap(['Developer 1', 'ana horvat', 'u2', 'Tester', 'Gone'], people, { 'Developer 1': 'u2', Gone: 'u9' }))
      .toEqual({ 'Developer 1': 'u2', 'ana horvat': 'u1', u2: 'u2', Tester: null, Gone: null });
    const parsed = { tasks: [{ ref: '1', assignments: [{ resource: 'file:Developer 1', units: 50, role: 'primary' }, { resource: 'file:u2', units: 50, role: 'contributor' }, { resource: 'file:Tester', units: 100, role: 'contributor' }] }] };
    expect(mapPeople(parsed, { 'Developer 1': 'u2', u2: 'u2', Tester: null }).tasks[0].assignments)
      .toEqual([{ resource: 'u2', units: 100, role: 'primary' }, { resource: 'file:Tester', units: 100, role: 'contributor' }]);
  });

  it('re-imports the original file (no keys) into the issues the user confirms, suggesting only unambiguous names', () => {
    const plan = demoPlan(), doc = new DOMParser().parseFromString(toMspdi(plan, schedule(plan), 'ADMS'), 'application/xml');
    for (const h of [...doc.getElementsByTagName('Hyperlink')]) h.remove();
    const parsed = parseMspdi(new XMLSerializer().serializeToString(doc)), keys = suggestedIssueKeys(parsed, plan);
    // Names used twice (the demo has two tasks of one name) are left for the user to choose.
    const same = t => plan.tasks.filter(p => p.key && p.name === t.name);
    expect(keys).toEqual(parsed.tasks.map(t => (same(t).length === 1 ? same(t)[0].key : '')));
    expect(keys.filter(k => !k)).toHaveLength(2);
    // Every row confirmed: the plan already matches the file, nothing is added.
    const confirmed = parsed.tasks.map((t, i) => keys[i] || plan.tasks.filter(p => p.key && p.name === t.name)[parsed.tasks.slice(0, i).filter(x => x.name === t.name).length].key);
    const all = updateCommand(matched(reviewedUpdate(parsed, plan, confirmed), plan), plan);
    expect(all).toMatchObject({ added: 0, updated: 0 });
    // The first phase left blank: it and its subtasks are not touched.
    const blank = [...confirmed]; blank[0] = '';
    const kids = parsed.tasks.slice(1).findIndex(t => t.level <= parsed.tasks[0].level) + 1, part = reviewedUpdate(parsed, plan, blank);
    expect(part.tasks).toHaveLength(parsed.tasks.length - kids);
    expect(part.skipped.at(-1)).toMatch(new RegExp('^' + kids + ' × tasks without a confirmed issue'));
    expect(() => reviewedUpdate(parsed, plan, confirmed.map(() => confirmed[1]))).toThrow(/more than once/);
    expect(() => reviewedUpdate(parsed, plan, ['XYZ-1'])).toThrow(/not in this plan/);
    // A task added in MS Project: marked NEW, it is added; the rest still update their issues.
    const added = [...confirmed]; added[1] = 'new';
    const withNew = updateCommand(matched(reviewedUpdate(parsed, plan, added), plan), plan);
    expect(withNew).toMatchObject({ added: 1 });
    expect(withNew.cmd.cmds.find(c => c.kind === 'add').task.name).toBe(parsed.tasks[1].name);
    // A name used twice in the plan (or the file) is never guessed.
    const twice = { ...plan, tasks: [...plan.tasks, { ...plan.tasks.find(t => t.name === parsed.tasks[1].name), id: '99999', key: 'ADMS-999' }] };
    expect(suggestedIssueKeys(parsed, twice)[1]).toBe('');
  });

  it('keeps custom fields under their names, actuals and cost in the description', () => {
    const xml = `<Project xmlns="http://schemas.microsoft.com/project"><ExtendedAttributes><ExtendedAttribute><FieldID>188743731</FieldID><FieldName>Text1</FieldName><Alias>Department</Alias></ExtendedAttribute>
<ExtendedAttribute><FieldID>188743732</FieldID><FieldName>Text2</FieldName></ExtendedAttribute></ExtendedAttributes><Tasks>
<Task><UID>1</UID><Name>Build</Name><OutlineLevel>1</OutlineLevel><Duration>PT8H0M0S</Duration><Notes>Line one
line two</Notes><Cost>123456</Cost><ActualCost>50000</ActualCost><ActualWork>PT4H30M0S</ActualWork>
<ExtendedAttribute><FieldID>188743731</FieldID><Value>Operations</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743732</FieldID><Value>X-1</Value></ExtendedAttribute>
<ExtendedAttribute><FieldID>188743999</FieldID><Value>7</Value></ExtendedAttribute></Task>
<Task><UID>2</UID><Name>Plain</Name><OutlineLevel>1</OutlineLevel></Task></Tasks></Project>`;
    const [build, plain] = parseMspdi(xml).tasks;
    expect(build.description).toBe('Line one\nline two\n\nFrom Microsoft Project:\n- Department: Operations\n- Text2: X-1\n- Custom field 188743999: 7\n- Actual work: 4.5 h\n- Cost: 1,234.56\n- Actual cost: 500.00');
    expect(plain.description).toBeUndefined();
  });

  it('updates the plan from its own export: unchanged file, no edits', () => {
    const plan = demoPlan(), u = updateCommand(matched(parseMspdi(toMspdi(plan, schedule(plan), 'ADMS')), plan), plan);
    expect(u.cmd.cmds).toEqual([]);
    expect(u.added).toBe(0); expect(u.missing).toEqual([]);
    expect(u.unchanged).toBe(plan.tasks.filter(t => !t.excluded && !t.external).length);
  });

  it('updates fields, moves, links and adds tasks by Jira key; leaves the rest alone', () => {
    const plan = demoPlan(), r = schedule(plan), doc = new DOMParser().parseFromString(toMspdi(plan, r, 'ADMS'), 'application/xml');
    const rows = [...doc.getElementsByTagName('Task')], get = (t, n) => t.getElementsByTagName(n)[0];
    const leaves = rows.filter(t => get(t, 'Summary').textContent === '0' && get(t, 'Milestone').textContent === '0');
    const [a, b] = leaves, keyOf = t => get(t, 'Hyperlink').textContent, task = k => plan.tasks.find(t => t.key === k);
    get(a, 'Name').textContent = 'Renamed';
    get(a, 'Duration').textContent = 'PT80H0M0S';
    for (const p of [...b.getElementsByTagName('PredecessorLink')]) p.remove(); // b loses its links
    const gone = rows.at(-1); gone.remove(); // a task deleted in Project stays in the plan
    const fresh = a.cloneNode(true); get(fresh, 'Hyperlink').remove(); get(fresh, 'Name').textContent = 'Brand new'; get(fresh, 'UID').textContent = '9999';
    for (const p of [...fresh.getElementsByTagName('PredecessorLink')]) p.remove();
    a.after(fresh);
    const before = plan.links.filter(l => l.to === task(keyOf(b)).id).length;
    const u = updateCommand(matched(parseMspdi(new XMLSerializer().serializeToString(doc)), plan), plan), next = apply(plan, u.cmd).plan;
    expect(task(keyOf(a)).id).toBe(next.tasks.find(t => t.name === 'Renamed').id);
    expect(next.tasks.find(t => t.name === 'Renamed').duration).toBe(4800);
    expect(next.links.filter(l => l.to === task(keyOf(b)).id)).toEqual([]);
    expect(u.links.removed).toBe(before);
    const added = next.tasks.find(t => t.name === 'Brand new');
    expect(added.id).toMatch(/^new:/); expect(added.parent).toBe(task(keyOf(a)).parent ?? null);
    expect(u).toMatchObject({ added: 1, updated: 1, missing: [expect.stringContaining(get(gone, 'Name').textContent)] });
    expect(next.tasks.find(t => t.key === keyOf(gone))).toEqual(plan.tasks.find(t => t.key === keyOf(gone)));
  });

  it('moves a task under another parent and never matches keys the plan does not have', () => {
    const plan = { projectStart: '2026-11-30', calendar: demoSettings().calendar, links: [{ from: '2', to: '3', type: 'FS', lag: 0 }], tasks: [
      { id: '1', key: 'P-1', name: 'Phase', parent: null, order: 1, duration: 0 }, { id: '2', key: 'P-2', name: 'Step', parent: '1', order: 1, duration: 480 },
      { id: '3', key: 'P-3', name: 'Loose', parent: null, order: 2, duration: 480 }] };
    const parsed = { tasks: [
      { ref: 'a', level: 1, name: 'Phase', key: 'P-1' }, { ref: 'b', level: 2, name: 'Step', key: 'P-2', duration: 480 }, { ref: 'c', level: 2, name: 'Loose', key: 'P-3', duration: 480 },
      { ref: 'x', level: 1, name: 'Other project', key: 'Q-7', duration: 480 }], links: [{ from: 'b', to: 'c', type: 'FS', lag: 0 }], skipped: [] };
    const u = updateCommand(parsed, plan), next = apply(plan, u.cmd).plan;
    expect(next.tasks.find(t => t.id === '3')).toMatchObject({ parent: '1', order: 2 });
    expect(next.links).toEqual([{ from: '2', to: '3', type: 'FS', lag: 0 }]);
    expect(next.tasks).toHaveLength(3);
    expect(u.notes[0]).toMatch(/^1 × tasks with a Jira key that is not in this plan/);
    expect(u).toMatchObject({ moved: 1, added: 0 });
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
  it('reads durations in hours and weeks, as the planner does', () => {
    expect(parseCsv('Name,Duration (days)\nA,4h\nB,2w\nC,"1,5"\nD,\n').tasks.map(t => t.duration)).toEqual([240, 2 * 5 * 480, 720, 0]);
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

describe('JSON backup of every planning field', () => {
  it('round-trips assignments and an excluded summary with its subtask', () => {
    const people = [{ resource: 'ana', units: 50, role: 'primary' }];
    const live = { ...demoPlan(), tasks: [{ id: '1', name: 'Phase', parent: null, order: 1, duration: 0 }, { id: '2', name: 'Work', parent: '1', order: 1, duration: 480 }], links: [] };
    const then = { ...live, tasks: [{ ...live.tasks[0], excluded: true }, { ...live.tasks[1], excluded: true, assignments: people, priority: 700 }] };
    const back = apply(live, restoreCommand(JSON.parse(JSON.stringify(backupOf(then, demoSettings()))), live).cmd).plan;
    expect(back.tasks.map(t => [t.excluded, t.assignments, t.priority])).toEqual([[true, undefined, undefined], [true, people, 700]]);
  });
});

describe('Excel', async () => {
  const { toXlsx, readXlsx, pipe } = await import('../src/io/xlsx.js');
  const { tableOf, parseTable } = await import('../src/io/csv.js');
  it('round-trips the demo plan through .xlsx', async () => {
    const plan = demoPlan(), bytes = toXlsx(tableOf(plan, schedule(plan)));
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]); // "PK"
    const rows = await readXlsx(bytes);
    expect(rows[0][4]).toBe('Name');
    const back = apply(empty(plan), importCommand(parseTable(rows), empty(plan)).cmd).plan;
    expect(shape(back)).toEqual(shape(plan));
  });
  it('reads shared strings, compressed parts and date serials as Excel writes them', async () => {
    // A workbook as Excel saves it: deflated parts, shared strings, a date as a serial number.
    const deflate = text => pipe(new TextEncoder().encode(text), new CompressionStream('deflate-raw'));
    const files = {
      'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId7"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId7" Type="t" Target="worksheets/sheet3.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><t>Start</t></si><si><r><t>Cut</t></r><r><t>over &amp; test</t></r></si></sst>',
      'xl/worksheets/sheet3.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2" s="3"><v>46356</v></c></row></sheetData></worksheet>'
    };
    // Build a deflated zip by hand (method 8) to exercise the reader's inflate path.
    const parts = [], central = []; let offset = 0; const enc = new TextEncoder();
    for (const [name, text] of Object.entries(files)) {
      const data = await deflate(text), n = enc.encode(name), loc = new DataView(new ArrayBuffer(30)), dir = new DataView(new ArrayBuffer(46));
      loc.setUint32(0, 0x04034b50, true); loc.setUint16(8, 8, true); loc.setUint32(18, data.length, true); loc.setUint16(26, n.length, true);
      dir.setUint32(0, 0x02014b50, true); dir.setUint16(10, 8, true); dir.setUint32(20, data.length, true); dir.setUint16(28, n.length, true); dir.setUint32(42, offset, true);
      parts.push(new Uint8Array(loc.buffer), n, data); central.push(new Uint8Array(dir.buffer), n); offset += 30 + n.length + data.length;
    }
    const end = new DataView(new ArrayBuffer(22)), cs = central.reduce((s, p) => s + p.length, 0);
    end.setUint32(0, 0x06054b50, true); end.setUint16(10, central.length / 2, true); end.setUint32(12, cs, true); end.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(end.buffer)], bytes = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
    all.reduce((at, p) => (bytes.set(p, at), at + p.length), 0);
    const rows = await readXlsx(bytes);
    expect(rows).toEqual([['Name', '', 'Start'], ['Cutover & test', '', 46356]]);
    expect(parseTable(rows).tasks[0]).toMatchObject({ name: 'Cutover & test', snet: '2026-11-30' });
  });
  it('refuses files that are not .xlsx', async () => {
    await expect(readXlsx(new Uint8Array([1, 2, 3]))).rejects.toThrow(/not an Excel/);
  });
});

describe('demo outline for a real project', () => {
  it('imports as a plan with people, costs and gates, and its risks name real tasks', () => {
    const demo = demoOutline(), empty = { projectStart: '2026-11-16', calendar: demoSettings().calendar, tasks: [], links: [] };
    const { cmd, count, links, dropped } = importCommand(demo, empty), plan = apply(empty, cmd).plan;
    expect([count, links, dropped]).toEqual([23, 21, 0]);
    const ids = new Set(demo.resources.map(r => checkResource(r).id));
    expect(plan.tasks.flatMap(t => t.assignments ?? []).every(a => ids.has(a.resource))).toBe(true);
    expect(plan.tasks.find(t => t.name === 'Factory acceptance test').costs[0].amount).toBe(6500);
    expect(demo.tasks.filter(t => t.gate).length).toBe(2);
    expect(demo.risks.every(r => r.kind && r.raid.tasks.every(n => plan.tasks.some(t => t.name === n)))).toBe(true);
    expect(schedule(plan).byId.size).toBe(23);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { createFakeJira } from '../src/fake-jira.js';
import { createService } from '../src/service.js';
import { demoJira, demoOrg, DEMO_PROJECT } from '../src/demo.js';
import { payloadFromTable, progressOf, checkPayload, checkHours, mergeHours, workItemBatches, MAX_RECORDS } from '../src/ingest.js';
import { parseRecords } from '../src/io/csv.js';

function setup({ fail } = {}) {
  const data = demoJira(), mem = new Map(), org = demoOrg(), jira = createFakeJira(data, { fail });
  const store = { get: async k => structuredClone(mem.get(k)), set: async (k, v) => mem.set(k, structuredClone(v)), delete: async k => mem.delete(k), claim: async k => (mem.has(k) ? false : (mem.set(k, 1), true)) };
  mem.set('org:resources', { chunks: 1 }); mem.set('org:resources:0', org.resources); mem.set('org:settings', org.settings);
  const service = createService({ store, jira });
  const ctx = { accountId: 'u1', projectId: DEMO_PROJECT, canAdmin: async () => true, isSiteAdmin: async () => true };
  const key = name => data.issues.find(i => i.fields.summary === name).key;
  return { data, mem, jira, service, ctx, key, call: (name, payload) => service.handle(name, ctx, payload) };
}

describe('imports from TFS and a time-charging tool', () => {
  it('sends all work items of an issue in one request, so its progress is the average of all of them', () => {
    // 60 issues, KAN-1 with items at the start and the end of the file.
    const items = [{ issue: 'KAN-1', state: 'Done' }, ...Array.from({ length: 59 }, (_, i) => ({ issue: 'KAN-' + (i + 2), state: 'New' })), { issue: 'kan-1', state: 'New' }];
    const batches = workItemBatches(items);
    expect(batches.map(b => new Set(b.map(r => r.issue.toUpperCase())).size)).toEqual([MAX_RECORDS, 10]);
    expect(batches[0].filter(r => r.issue.toUpperCase() === 'KAN-1')).toHaveLength(2);
    expect(progressOf(checkPayload({ workItems: batches[0] }).workItems.filter(r => r.issue === 'KAN-1'))).toBe(50);
    // Many items of one issue count once.
    expect(checkPayload({ workItems: Array.from({ length: 200 }, () => ({ issue: 'KAN-1', state: 'Done' })) }).workItems).toHaveLength(200);
  });
  it('turns work item states and work into progress', () => {
    expect(progressOf([{ state: 'Closed' }])).toBe(100);
    expect(progressOf([{ state: 'Active', completed: 6, remaining: 2 }, { state: 'New' }])).toBe(38);
    expect(progressOf([{ state: 'Active' }])).toBe(null);
    expect(() => checkPayload({ hours: [{ issue: 'ADMS-1', person: 'x', date: '20.11.2026', hours: 8 }] })).toThrow(/YYYY-MM-DD/);
  });

  it('reads charged hours and work items from CSV', () => {
    const hours = payloadFromTable(parseRecords('Issue;Person;Date;Hours\nADMS-5;Ivana Kovač;2026-11-20;7,5\n'));
    expect(hours.hours[0]).toMatchObject({ issue: 'ADMS-5', person: 'Ivana Kovač', hours: '7,5' });
    expect(checkPayload(hours).hours[0].hours).toBe(7.5);
    expect(payloadFromTable(parseRecords('Jira key,State,Remaining Work\nADMS-5,Active,4\n')).workItems[0]).toMatchObject({ state: 'Active', remaining: '4' });
  });

  it('sets progress, logs hours once, and charges them to the right person', async () => {
    const { data, mem, jira, call, key } = setup(), design = key('Network model design');
    const payload = { source: 'TFS', workItems: [{ issue: design, state: 'Active', completed: 30, remaining: 10 }, { issue: 'NOPE-1', state: 'Closed' }],
      hours: [{ issue: design, person: 'Ivana Kovač', date: '2026-11-20', hours: 4 }, { issue: design, person: 'ivana kovač', date: '2026-11-20', hours: 3 }, { issue: design, person: 'Someone Else', date: '2026-11-21', hours: 2, ref: 'T-9' }] };
    const first = await call('importExternal', { payload });
    expect(first.progress).toEqual({ updated: 1, unchanged: 0 });
    expect(first.hours).toEqual({ created: 2, updated: 0, unchanged: 0 });
    expect(first.skipped.join()).toMatch(/NOPE-1.*Someone Else/s);
    expect(data.issues.find(i => i.key === design).properties.pmplanner.progress).toBe(75);
    expect(mem.get('p:' + DEMO_PROJECT + ':rev')).toBe(1); // open planners must reload
    // Same data again: nothing changes. Changed hours update the same worklog.
    expect((await call('importExternal', { payload })).hours).toEqual({ created: 0, updated: 0, unchanged: 2 });
    payload.hours[2].hours = 5;
    expect((await call('importExternal', { payload })).hours).toEqual({ created: 0, updated: 1, unchanged: 1 });
    // The charged person comes from worklog properties, read in bulk, not one request per issue.
    const perIssue = vi.spyOn(jira, 'worklogs');
    const { actuals } = await call('getActuals');
    expect(perIssue).not.toHaveBeenCalled();
    const mine = actuals.filter(a => a.issueId === data.issues.find(i => i.key === design).id && a.date >= '2026-11-20');
    expect(mine.map(a => [a.accountId, a.minutes])).toEqual(expect.arrayContaining([['u3', 420], ['app', 300]]));
  });

  it('adds up rows of one person, day and issue across the whole file, not per request', async () => {
    const { data, call, key } = setup(), design = key('Network model design'), isoDay = i => '2026-10-' + String(i + 1).padStart(2, '0');
    const rows = [...Array.from({ length: 49 }, (_, i) => ({ issue: design, person: 'Ivana Kovač', date: i < 25 ? isoDay(i) : '2026-09-' + String(i - 24).padStart(2, '0'), hours: 1 })),
      { issue: design, person: 'Luka Novak', date: '2026-11-02', hours: '3' }, { issue: design.toLowerCase(), person: ' luka novak ', date: '2026-11-02', hours: '2,0' }];
    const hours = mergeHours(rows.map(checkHours));
    expect(hours).toHaveLength(50);
    for (let i = 0; i < hours.length; i += MAX_RECORDS) await call('importExternal', { payload: { source: 'file', hours: hours.slice(i, i + MAX_RECORDS) } });
    const logs = data.issues.find(i => i.key === design).worklogs.filter(w => w.started.startsWith('2026-11-02'));
    expect(logs.map(w => w.timeSpentSeconds)).toEqual([5 * 3600]);
  });

  it('moves the plan revision before the first edit, so a call cut short still makes open planners reload', async () => {
    const fail = new Set(), { data, mem, call, key } = setup({ fail }), design = key('Network model design');
    fail.add(data.issues.find(i => i.key === design).id);
    expect(await call('importExternal', { payload: { workItems: [{ issue: design, progress: 55 }] } })).toHaveProperty('error');
    expect(mem.get('p:' + DEMO_PROJECT + ':rev')).toBe(1);
  });

  it('keeps planner uploads inside the project and to project admins', async () => {
    const { service, ctx, key } = setup();
    const payload = { hours: [{ issue: key('SCADA upgrade'), person: 'Luka Novak', date: '2026-12-02', hours: 1 }] };
    expect((await service.handle('importExternal', ctx, payload.hours && { payload })).skipped[0]).toMatch(/not an issue of this project/);
    expect((await service.handle('importExternal', { ...ctx, canAdmin: async () => false }, { payload })).error).toMatch(/administrators/);
    expect((await service.importFromHook(payload)).hours.created).toBe(1); // the web trigger reaches every project
  });
});

it('every answer the import web trigger picks is a static output in manifest.yml', async () => {
  const { readFileSync } = await import('node:fs');
  const used = [...readFileSync(new URL('../src/index.js', import.meta.url), 'utf8').matchAll(/outputKey: (?:out\.error \? )?'([^']+)'(?: : '([^']+)')?/g)].flatMap(m => m.slice(1)).filter(Boolean);
  const outputs = [...readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8').matchAll(/- key: ([\w-]+)\r?\n\s+statusCode/g)].map(m => m[1]);
  expect(used.sort()).toEqual(['bad-json', 'imported', 'not-post', 'off', 'rejected', 'wrong-token']);
  for (const k of used) expect(outputs).toContain(k);
});

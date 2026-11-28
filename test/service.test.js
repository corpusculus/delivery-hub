import { describe, it, expect } from 'vitest';
import { createService } from '../src/service.js';
import { createFakeJira, START_FIELD } from '../src/fake-jira.js';
import { demoJira, demoSettings, DEMO_PROJECT } from '../src/demo.js';
import { changes, changeCount, renameTasks, markSaved, toPlan, propertyOf } from '../src/jira-map.js';
import { schedule } from '../src/scheduler/schedule.js';
import { apply, history } from '../src/scheduler/commands.js';

const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), delete: async k => void m.delete(k), claim: async k => !m.has(k) && !!m.set(k, 1), m }; };
const setup = ({ admin = true, fail } = {}) => {
  const data = demoJira(), jira = createFakeJira(data, { fail });
  const store = memStore({ ['p:' + DEMO_PROJECT + ':settings']: demoSettings() });
  const service = createService({ store, jira });
  const ctx = { projectId: DEMO_PROJECT, accountId: 'me', canAdmin: async () => admin };
  return { data, jira, store, service, ctx, call: (name, p) => service.handle(name, ctx, p) };
};

/** The browser's save loop, as in static/planner/save.js but without chunking. */
async function save(call, rev, loaded, plan) {
  const begin = await call('beginSave', { rev });
  if (begin.error) return begin;
  let c = changes(loaded, plan, schedule(plan));
  if (c.create.length) plan = renameTasks(plan, (await call('createIssues', { rev: begin.rev, items: c.create })).ids);
  c = changes(loaded, plan, schedule(plan));
  const upd = await call('updateIssues', { rev: begin.rev, items: c.update });
  const ln = await call('linkIssues', { rev: begin.rev, add: c.linkAdd, remove: c.linkRemove });
  const failed = new Set(upd.failed.map(f => f.id));
  return { rev: begin.rev, plan: markSaved(plan, c.update.filter(u => !failed.has(u.id)), ln.added), upd, ln };
}

describe('demo plan', () => {
  it('loads with no pending changes', async () => {
    const { call } = setup(), res = await call('getPlan');
    expect(res.plan.tasks).toHaveLength(23);
    expect(res.plan.links.length).toBeGreaterThan(15);
    expect(changeCount(changes(res.plan, res.plan, schedule(res.plan)))).toBe(0);
    const r = schedule(res.plan, { today: '2026-11-28' });
    expect(r.warnings).toEqual([]);
    expect(r.rows.find(x => x.task.name === 'Go-live').summary).toBe(true);
  });
});

describe('jira mapping', () => {
  it('reads Jira link direction: the inward issue is the predecessor', () => {
    const settings = demoSettings();
    const issues = [{ id: '1', key: 'A-1', fields: { summary: 'a', issuelinks: [{ id: '9', type: { name: 'Blocks' }, outwardIssue: { id: '2' } }] } },
      { id: '2', key: 'A-2', fields: { summary: 'b', issuelinks: [{ id: '9', type: { name: 'Blocks' }, inwardIssue: { id: '1' } }] }, properties: { pmplanner: { v: 1, parent: null, order: 0, duration: 480, preds: { 1: { type: 'SS', lag: 60 } } } } }];
    expect(toPlan(issues, settings).links).toEqual([{ from: '1', to: '2', type: 'SS', lag: 60, jiraId: '9' }]);
  });
  it('gives unplanned issues their Jira dates and estimate', () => {
    const issues = [{ id: '1', key: 'A-1', fields: { summary: 'a', [START_FIELD]: '2026-12-01', duedate: '2026-12-03' } }, { id: '2', key: 'A-2', fields: { summary: 'b', timeoriginalestimate: 7200 } }];
    const [a, b] = toPlan(issues, demoSettings()).tasks;
    expect(a).toMatchObject({ snet: '2026-12-01', duration: 3 * 480, saved: null });
    expect(b).toMatchObject({ duration: 120, snet: undefined });
  });
  it('stores only non-default dependency details on the successor', () => {
    expect(propertyOf({ id: 'b', duration: 480 }, [{ from: 'a', to: 'b', type: 'FS', lag: 0 }, { from: 'c', to: 'b', type: 'FF', lag: -480 }])).toEqual({ v: 1, parent: null, order: 0, duration: 480, preds: { c: { type: 'FF', lag: -480 } } });
  });
});

describe('saving', () => {
  it('writes only what changed, creates new issues and links them', async () => {
    const { call, data } = setup();
    const res = await call('getPlan'), h = history(res.plan);
    const design = res.plan.tasks.find(t => t.name === 'Network model design');
    h.run({ kind: 'set', id: design.id, field: 'duration', value: 15 * 480 });
    h.run({ kind: 'add', task: { id: 'new:1', name: 'Security review', duration: 2 * 480, parent: design.parent, order: 99 } });
    h.run({ kind: 'link', from: design.id, to: 'new:1', type: 'SS', lag: 480 });
    const c = changes(res.plan, h.plan, schedule(h.plan));
    expect(c.create).toHaveLength(1);
    expect(c.update.length).toBeGreaterThan(1); // the task and everything after it moved
    const out = await save(call, res.rev, res.plan, h.plan);
    expect(out.upd.failed).toEqual([]);
    expect(out.ln.added).toHaveLength(1);
    // Reload: Jira holds the new schedule, the new issue and its SS +1d link.
    const again = await call('getPlan');
    expect(changeCount(changes(again.plan, again.plan, schedule(again.plan)))).toBe(0);
    const made = again.plan.tasks.find(t => t.name === 'Security review');
    expect(made.key).toMatch(/^ADMS-\d+$/);
    expect(again.plan.links.find(l => l.to === made.id)).toMatchObject({ from: design.id, type: 'SS', lag: 480 });
    expect(data.issues.find(i => i.id === design.id).fields.duedate).toBe(schedule(again.plan).byId.get(design.id).finishDate);
    // The saved plan has nothing left to write either.
    expect(changeCount(changes(again.plan, out.plan, schedule(out.plan)))).toBe(0);
  });

  it('removes a deleted dependency from Jira', async () => {
    const { call, data } = setup();
    const res = await call('getPlan'), l = res.plan.links[0];
    const plan = apply(res.plan, { kind: 'unlink', from: l.from, to: l.to }).plan;
    const out = await save(call, res.rev, res.plan, plan);
    expect(out.ln.removed).toEqual([l.jiraId]);
    expect(data.links.some(x => x.id === l.jiraId)).toBe(false);
  });

  it('refuses a save from an old revision', async () => {
    const { call } = setup(), res = await call('getPlan');
    expect((await call('beginSave', { rev: res.rev })).rev).toBe(1);
    expect(await call('beginSave', { rev: res.rev })).toMatchObject({ code: 'stale' });
    expect(await call('updateIssues', { rev: 0, items: [] })).toMatchObject({ code: 'stale' });
  });

  it('reports issues Jira refused and saves the rest', async () => {
    const { call } = setup({ fail: new Set(['10101']) });
    const res = await call('getPlan'), first = res.plan.tasks.find(t => t.id === '10101');
    let plan = res.plan;
    for (const t of plan.tasks.filter(t => !t.milestone && t.duration)) plan = apply(plan, { kind: 'set', id: t.id, field: 'duration', value: t.duration + 480 }).plan;
    const out = await save(call, res.rev, res.plan, plan);
    expect(out.upd.failed).toEqual([expect.objectContaining({ id: first.id, error: expect.stringMatching(/appropriate screen/) })]);
    // The refused issue still counts as a change; the rest do not.
    expect(changes(res.plan, out.plan, schedule(out.plan)).update.map(u => u.id)).toEqual([first.id]);
  });
});

describe('commands', () => {
  it('undo restores the plan and redo repeats the edit', async () => {
    const { call } = setup(), res = await call('getPlan'), h = history(res.plan), t = res.plan.tasks[1];
    h.run({ kind: 'batch', cmds: [{ kind: 'set', id: t.id, field: 'name', value: 'Renamed' }, { kind: 'move', id: t.id, parent: null, order: 50 }] });
    h.undo();
    expect(h.plan.tasks[1]).toEqual(t);
    h.redo();
    expect(h.plan.tasks[1]).toMatchObject({ name: 'Renamed', parent: null });
  });
  it('rejects links that make a loop or touch a summary', async () => {
    const { call } = setup(), res = await call('getPlan'), [a, b] = res.plan.links;
    expect(() => apply(res.plan, { kind: 'link', from: a.to, to: a.from })).toThrow(/loop/);
    const summary = res.plan.tasks.find(t => t.parent == null);
    expect(() => apply(res.plan, { kind: 'link', from: summary.id, to: b.to })).toThrow(/summary/);
  });
});

describe('settings and baselines', () => {
  it('lets only project admins change settings', async () => {
    expect(await setup({ admin: false }).call('saveSettings', { settings: { jql: 'type != Bug' } })).toMatchObject({ error: expect.stringMatching(/administrators/) });
    const ok = await setup().call('saveSettings', { settings: { jql: 'type != Bug', calendar: { holidays: ['2027-01-06'] } } });
    expect(ok.settings).toMatchObject({ jql: 'type != Bug', calendar: { holidays: ['2027-01-06'], week: [0, 480, 480, 480, 480, 480, 0] } });
    expect(await setup().call('saveSettings', { settings: { calendar: { week: [0, 0, 0, 0, 0, 0, 0] } } })).toMatchObject({ error: expect.stringMatching(/weekday/) });
  });
  it('stores baselines in chunks and returns them', async () => {
    const { call } = setup(), rows = Array.from({ length: 4500 }, (_, i) => [String(20000 + i), '2026-12-01', '2026-12-02', 480]);
    const { baseline } = await call('saveBaseline', { name: 'Baseline 1', rows });
    expect(baseline.chunks).toBe(3);
    expect((await call('getBaseline', { id: baseline.id })).rows).toEqual(rows);
    expect((await call('deleteBaseline', { id: baseline.id })).baselines).toEqual([]);
  });
  it('needs a Jira project', async () => {
    const { service } = setup();
    expect(await service.handle('getPlan', { accountId: 'x', canAdmin: async () => true }, {})).toMatchObject({ error: expect.stringMatching(/project/) });
  });
});

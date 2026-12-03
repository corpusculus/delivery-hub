import { describe, it, expect, vi } from 'vitest';
import { createService, SYNC_QUIET } from '../src/service.js';
import { createFakeJira, START_FIELD, TEAM_DATE_FIELD } from '../src/fake-jira.js';
import { demoJira, demoSettings, demoSettings2, DEMO_PROJECT } from '../src/demo.js';
import { changes, changeCount, renameTasks, markSaved, toPlan, toRaid, propertyOf } from '../src/jira-map.js';
import { schedule } from '../src/scheduler/schedule.js';
import { apply, history } from '../src/scheduler/commands.js';
import { saveAll } from '../src/save.js';
import { isoAdd } from '../src/scheduler/calendar.js';
import { previewTeamDate, dateImpact, proposalsIn } from '../src/plan-review.js';

const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), delete: async k => void m.delete(k), claim: async k => !m.has(k) && !!m.set(k, 1), m }; };
const setup = ({ admin = true, fail } = {}) => {
  const data = demoJira(), jira = createFakeJira(data, { fail });
  const store = memStore({ ['p:' + DEMO_PROJECT + ':settings']: demoSettings(), 'p:10001:settings': demoSettings2() });
  const service = createService({ store, jira });
  const ctx = { projectId: DEMO_PROJECT, accountId: 'me', canAdmin: async () => admin, isSiteAdmin: async () => admin };
  return { data, jira, store, service, ctx, call: (name, p) => service.handle(name, ctx, p) };
};

const save = async (call, rev, loaded, plan) => {
  let upd = { failed: [] }, ln = { added: [], removed: [] };
  // Record what the chunk calls returned, to assert on them.
  const spy = async (name, p) => { const r = await call(name, p); if (r.error) throw Object.assign(new Error(r.error), { code: r.code }); if (name === 'updateIssues') upd.failed.push(...r.failed); if (name === 'linkIssues') { ln.added.push(...r.added); ln.removed.push(...r.removed); } return r; };
  const out = await saveAll({ call: spy, rev, loaded, plan });
  return { ...out, upd, ln };
};

describe('demo plan', () => {
  it('previews a Team date, keeps its linked impacts visible, and publishes only a current proposal', async () => {
    const { data, call, jira } = setup();
    const issue = data.issues.find(i => i.key === 'ADMS-7');
    const proposed = isoAdd(issue.fields.duedate, 2);
    issue.fields[TEAM_DATE_FIELD] = proposed;
    const { plan, rev } = await call('getPlan');
    expect(proposalsIn(plan).map(t => t.id)).toEqual([issue.id]);
    const preview = previewTeamDate(plan, issue.id, {});
    expect(preview.result.byId.get(issue.id).finishDate).toBe(proposed);
    const next = apply(plan, preview.command).plan;
    expect(dateImpact(next, preview.result, changes(plan, next, preview.result).update).length).toBeGreaterThan(1);
    expect(await call('checkTeamDates', { proposals: [{ id: issue.id, date: proposed }] })).toEqual({ changed: [] });
    const before = issue.fields.duedate;
    await jira.editIssue(issue.id, { fields: { [TEAM_DATE_FIELD]: isoAdd(proposed, 1) } });
    expect(await call('checkTeamDates', { proposals: [{ id: issue.id, date: proposed }] })).toEqual({ changed: [issue.id] });
    const begun = await call('beginSave', { rev });
    const rejected = await call('updateIssues', { rev: begun.rev, items: [{ id: issue.id, due: proposed, proposedDate: proposed }] });
    expect(rejected.failed[0].error).toMatch(/Team date changed/);
    expect(issue.fields.duedate).toBe(before);
  });

  it('enables a Project plan from the portfolio and only shares the installed app route', async () => {
    const { data, call, service, ctx } = setup();
    await expect(call('enableProjectPlan', { projectId: DEMO_PROJECT })).resolves.toEqual({ enabled: true });
    const context = { ...ctx, projectKey: 'ADMS', appId: 'projects-app', environmentId: 'test-env' };
    await service.handle('sharePlanRoute', context, { path: '/jira/software/projects/ADMS/apps/other-app/test-env' });
    expect(data.projectProperties[DEMO_PROJECT]['pmplanner-route']).toBeUndefined();
    const path = '/jira/software/projects/ADMS/apps/projects-app/test-env';
    await service.handle('sharePlanRoute', context, { path });
    expect(data.projectProperties[DEMO_PROJECT]['pmplanner-route']).toEqual({ path });
    expect(data.projectProperties[DEMO_PROJECT]['pmplanner-page']).toEqual({ enabled: true });
  });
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
  it('drops planning values that fail the planner\'s checks (anyone who may edit the issue can write the property)', () => {
    const settings = demoSettings();
    const issues = [{ id: '1', key: 'A-1', fields: { summary: 'a' }, properties: { pmplanner: { v: 1, parent: null, order: 'x', duration: 'long', progress: '<b>', assignments: 'x', deadline: '2026-13-45', priority: '9"><b>', gate: 'x', costs: [{}], milestone: true } } },
      { id: '2', key: 'A-2', fields: { summary: 'r', labels: ['raid-risk'] }, properties: { pmplanner: { v: 1, raid: { probability: '<b>', impact: 3, tasks: 'x', mitigation: {} } } } }];
    const plan = { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan(issues, settings) }, [t] = plan.tasks;
    expect(t).toMatchObject({ order: 1, duration: settings.calendar.dayMinutes, progress: 0, milestone: true });
    for (const f of ['assignments', 'priority', 'gate', 'costs', 'deadline']) expect(t[f]).toBeUndefined();
    expect(() => schedule(plan)).not.toThrow();
    expect(toRaid(issues)[0]).toMatchObject({ probability: null, impact: 3, tasks: [], mitigation: '' });
  });
  it('leaves finished issues on their Jira dates: they neither move nor push their successors', () => {
    const settings = demoSettings(), plan = { projectStart: '2026-12-01', calendar: settings.calendar, links: [{ from: '1', to: '2', type: 'FS', lag: 0 }], tasks: [
      { id: '1', key: 'X-1', name: 'Done long ago', duration: 960, done: true, jira: { start: '2025-06-02', due: '2025-06-03', summary: 'Done long ago' }, saved: null },
      { id: '2', key: 'X-2', name: 'Next', duration: 480, jira: { start: null, due: null, summary: 'Next' }, saved: null }] };
    const r = schedule(plan);
    expect([r.byId.get('1').startDate, r.byId.get('2').startDate]).toEqual(['2025-06-02', '2026-12-01']);
    expect(changes(plan, plan, r).update.find(u => u.id === '1')).toMatchObject({ start: '2025-06-02', due: '2025-06-03' });
    // Closed with a due date only: still kept.
    plan.tasks[0].jira = { start: null, due: '2025-06-03', summary: 'Done long ago' };
    expect(changes(plan, plan, schedule(plan)).update.find(u => u.id === '1')).toMatchObject({ start: null, due: '2025-06-03' });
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
    await expect(save(call, res.rev, res.plan, res.plan)).rejects.toMatchObject({ code: 'stale' });
    expect(await call('beginSave', { rev: res.rev })).toMatchObject({ code: 'stale' });
    expect(await call('updateIssues', { rev: 0, items: [] })).toMatchObject({ code: 'stale' });
  });

  it('saves of a project that requires approval are for project admins and the background sync', async () => {
    const { service, ctx, store } = setup(), user = { ...ctx, accountId: 'pm', canAdmin: async () => false };
    await store.set('p:' + DEMO_PROJECT + ':settings', { ...demoSettings(), requireApproval: true });
    for (const [name, p] of [['beginSave', { rev: 0 }], ['updateIssues', { rev: 0, items: [] }], ['createIssues', { rev: 0, items: [] }], ['linkIssues', { rev: 0 }]])
      expect(await service.handle(name, user, p)).toMatchObject({ error: expect.stringMatching(/requires approval/) });
    expect(await service.handle('beginSave', { ...user, accountId: 'app' }, { rev: 0 })).toEqual({ rev: 1 });
    expect(await service.handle('beginSave', ctx, { rev: 1 })).toEqual({ rev: 2 });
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

describe('assignees, descriptions and large saves', () => {
  const accountOf = id => (/^u\d+$/.test(id) ? id : null);
  const addNew = (h, id, name, extra = {}) => h.run({ kind: 'add', task: { id, name, duration: 480, parent: null, order: 900 + Number(id.split(':').pop()), ...extra } });
  const text = adf => adf.content.map(p => p.content.map(c => c.text).join('')).join('\n');

  it('lists the project\'s people and remembers who the names in an imported file are', async () => {
    const { call } = setup();
    expect((await call('getPlan')).people).toContainEqual({ accountId: 'u2', name: 'Marko Babić' });
    await call('saveImportPeople', { map: { 'Developer 1': 'u2', Tester: null } });
    expect((await call('getPlan')).importPeople).toEqual({ 'Developer 1': 'u2', Tester: null });
    expect((await call('saveImportPeople', { map: { x: 'not a person!' } })).error).toBeTruthy();
  });

  it('creates issues with their primary person as assignee and the description; one Jira will not assign is created unassigned', async () => {
    const { call, data } = setup(), res = await call('getPlan'), h = history(res.plan);
    addNew(h, 'new:a:1', 'Cable pull', { assignments: [{ resource: 'u3', units: 50, role: 'contributor' }, { resource: 'u2', units: 100, role: 'primary' }], description: 'Notes\nline two' });
    addNew(h, 'new:a:2', 'Outsider', { assignments: [{ resource: 'u99', units: 100, role: 'primary' }] });
    addNew(h, 'new:a:3', 'Placeholder', { assignments: [{ resource: 'file:Developer 1', units: 100, role: 'primary' }] });
    const out = await saveAll({ call: async (n, p) => { const r = await call(n, p); if (r.error) throw new Error(r.error); return r; }, rev: res.rev, loaded: res.plan, plan: h.plan, accountOf });
    expect(out).toMatchObject({ failed: [], planned: 3, created: 3 });
    expect(out.warnings).toEqual([expect.objectContaining({ what: expect.stringContaining('Outsider'), error: expect.stringMatching(/without an assignee/) })]);
    const issue = name => data.issues.find(i => i.fields.summary === name);
    expect(issue('Cable pull').fields.assignee.accountId).toBe('u2');
    expect(text(issue('Cable pull').fields.description)).toBe('Notes\nline two');
    expect(issue('Outsider').fields.assignee).toBeNull();
    expect(issue('Placeholder').fields.assignee).toBeNull();
    // Saved: nothing left to write, and the people stay in the plan.
    const again = await call('getPlan');
    expect(changeCount(changes(again.plan, again.plan, schedule(again.plan), { accountOf }))).toBe(0);
    expect(again.plan.tasks.find(t => t.name === 'Placeholder').assignments).toEqual([{ resource: 'file:Developer 1', units: 100, role: 'primary' }]);
  });

  it('writes an existing issue\'s assignee only when the plan\'s primary person changed, never undoing a reassignment made in Jira', async () => {
    const { call, data } = setup(), res = await call('getPlan');
    const [a, b] = res.plan.tasks.filter(t => t.assignments?.length && !t.done);
    // Someone reassigns b in Jira; the plan does not touch b's people.
    data.issues.find(i => i.id === b.id).fields.assignee = { accountId: 'u6', displayName: 'Tomislav Perić' };
    const h = history(res.plan), other = ['u1', 'u2'].find(u => u !== a.assignments[0].resource);
    h.run({ kind: 'set', id: a.id, field: 'assignments', value: [{ resource: other, units: 100, role: 'primary' }] });
    h.run({ kind: 'set', id: b.id, field: 'duration', value: b.duration + 480 });
    const c = changes(res.plan, h.plan, schedule(h.plan), { accountOf });
    expect(c.update.find(u => u.id === a.id).assignee).toBe(other);
    expect(c.update.find(u => u.id === b.id)).not.toHaveProperty('assignee');
    // Without accountOf (the background sync) assignees are never written.
    expect(changes(res.plan, h.plan, schedule(h.plan)).update.find(u => u.id === a.id)).not.toHaveProperty('assignee');
    await saveAll({ call: async (n, p) => { const r = await call(n, p); if (r.error) throw new Error(r.error); return r; }, rev: res.rev, loaded: res.plan, plan: h.plan, accountOf });
    expect(data.issues.find(i => i.id === a.id).fields.assignee.accountId).toBe(other);
    expect(data.issues.find(i => i.id === b.id).fields.assignee.accountId).toBe('u6');
  });

  it('picks up issues Jira created in a call that timed out, and never creates them twice', async () => {
    const { call, data } = setup(), res = await call('getPlan'), h = history(res.plan);
    for (let i = 0; i < 23; i++) addNew(h, 'new:t:' + i, 'Imported ' + i);
    const before = data.issues.length;
    let lost = 0, lookups = true;
    const flaky = async (n, p) => {
      if (n === 'findCreated' && !lookups) throw new Error('Jira is slow');
      const r = await call(n, p);
      if (r.error) throw new Error(r.error);
      // The second chunk reaches Jira, but its answer never comes back.
      if (n === 'createIssues' && ++lost === 2) throw new Error('The request timed out.');
      return r;
    };
    const out = await saveAll({ call: flaky, rev: res.rev, loaded: res.plan, plan: h.plan, wait: async () => {} });
    expect(out).toMatchObject({ failed: [], planned: 23, created: 23 });
    expect(data.issues.length).toBe(before + 23);
    expect(out.plan.tasks.filter(t => t.id.startsWith('new:'))).toEqual([]);

    // Worse: the lookup fails too. The chunk is reported, its tasks stay new, and the next Save picks them up instead of creating them.
    const { call: call2, data: data2 } = setup(), res2 = await call2('getPlan'), h2 = history(res2.plan);
    for (let i = 0; i < 12; i++) addNew(h2, 'new:u:' + i, 'Imported ' + i);
    const before2 = data2.issues.length;
    let creates = 0, lookupDown = true;
    const broken = async (n, p) => {
      if (n === 'findCreated' && lookupDown) throw new Error('Jira is slow');
      const r = await call2(n, p);
      if (r.error) throw new Error(r.error);
      if (n === 'createIssues' && ++creates === 1) throw new Error('The request timed out.');
      return r;
    };
    const one = await saveAll({ call: broken, rev: res2.rev, loaded: res2.plan, plan: h2.plan, wait: async () => {} });
    lookupDown = false;
    expect(one.failed).toEqual([expect.objectContaining({ what: expect.stringMatching(/^10 new issues/), error: expect.stringMatching(/Save again/) })]);
    expect(one.created).toBe(2);
    const two = await saveAll({ call: broken, rev: one.rev, loaded: one.loaded, plan: one.plan, wait: async () => {} });
    expect(two).toMatchObject({ failed: [], planned: 10, created: 10 });
    expect(data2.issues.length).toBe(before2 + 12);
  });
});

describe('writes outside a save', () => {
  it('move the plan revision, so a planner opened before cannot save stale properties over them', async () => {
    const { call } = setup(), res = await call('getPlan'), gate = res.plan.tasks.find(t => t.name === 'Design approved');
    expect((await call('decideGate', { id: gate.id, decision: 'approved' })).rev).toBe(res.rev + 1);
    expect(await call('beginSave', { rev: res.rev })).toMatchObject({ code: 'stale' });
    await call('includeIssue', { id: gate.id });
    expect((await call('getPlan')).rev).toBe(res.rev + 2);
  });
  it('edits quietly only for project admins; others go straight to a normal edit', async () => {
    const { call, jira } = setup({ admin: false }), res = await call('getPlan'), t = res.plan.tasks.find(x => x.name === 'Network model design');
    const edit = vi.spyOn(jira, 'editIssue');
    await save(call, res.rev, res.plan, apply(res.plan, { kind: 'set', id: t.id, field: 'name', value: 'Renamed' }).plan);
    expect(edit.mock.calls.length).toBeGreaterThan(0);
    expect(edit.mock.calls.every(c => c[2]?.quiet === false)).toBe(true);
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
  it('shows the Project plan tab only in projects whose admin turned it on', async () => {
    const { call, data } = setup();
    expect((await call('saveSettings', { settings: { showPage: true } })).settings.showPage).toBe(true);
    expect(data.projectProperties[DEMO_PROJECT]['pmplanner-page']).toEqual({ enabled: true });
    await call('saveSettings', { settings: { showPage: false } });
    expect(data.projectProperties[DEMO_PROJECT]['pmplanner-page']).toEqual({ enabled: false });
  });
  it('stores baselines in chunks and returns them', async () => {
    const { call } = setup(), rows = Array.from({ length: 4500 }, (_, i) => [String(20000 + i), '2026-12-01', '2026-12-02', 480]);
    const { baseline } = await call('saveBaseline', { name: 'Baseline 1', rows });
    expect(baseline.chunks).toBe(3);
    expect((await call('getBaseline', { id: baseline.id })).rows).toEqual(rows);
    expect((await call('deleteBaseline', { id: baseline.id })).baselines).toEqual([]);
  });
  it('keeps the scope filter inside the project, even when it closes the bracket and ORs in another project', async () => {
    const { call, store, data } = setup();
    await store.set('p:' + DEMO_PROJECT + ':settings', { ...demoSettings(), jql: 'id > 0) OR (project = 10001' });
    const other = new Set(data.issues.filter(i => i.fields.project?.id === '10001').map(i => i.id)), res = await call('getPlan');
    expect(res.plan.tasks.filter(t => !t.external).some(t => other.has(t.id))).toBe(false);
    expect(res.plan.tasks.length).toBeGreaterThan(0);
  });
  it('keeps baseline costs only from and for callers who may see costs, and never the work', async () => {
    const { service, ctx, store } = setup(), user = { ...ctx, accountId: 'pm', isSiteAdmin: async () => false, canAdmin: async () => false }, rows = [['10101', '2026-12-01', '2026-12-02', 480, 640, 480]];
    const { baseline: mine } = await service.handle('saveBaseline', ctx, { name: 'Finance', rows });
    expect(await store.get('p:' + DEMO_PROJECT + ':baseline:' + mine.id + ':0')).toEqual([rows[0].slice(0, 5)]);
    expect((await service.handle('getBaseline', ctx, { id: mine.id })).rows).toEqual([rows[0].slice(0, 5)]);
    expect((await service.handle('getBaseline', user, { id: mine.id })).rows).toEqual([rows[0].slice(0, 4)]);
    expect((await service.handle('getProjectsData', user, { ids: [DEMO_PROJECT] })).projects[0].baseline).toEqual([rows[0].slice(0, 4)]);
    await service.handle('deleteBaseline', ctx, { id: mine.id });
    const { baseline: theirs } = await service.handle('saveBaseline', user, { name: 'No rates', rows: [['10101', '2026-12-01', '2026-12-02', 480, 0, 480]] });
    expect((await service.handle('getBaseline', ctx, { id: theirs.id })).rows).toEqual([rows[0].slice(0, 4)]); // no cost, not a budget of 0
  });
  it('needs a Jira project', async () => {
    const { service } = setup();
    expect(await service.handle('getPlan', { accountId: 'x', canAdmin: async () => true, isSiteAdmin: async () => true }, {})).toMatchObject({ error: expect.stringMatching(/project/) });
  });
});

describe('phase 2 backend', () => {
  it('reads RAID items apart from the schedule and creates new ones as labelled Jira issues', async () => {
    const { call, data } = setup(), res = await call('getPlan');
    expect(res.raid.map(r => r.kind).sort()).toEqual(['assumption', 'change', 'issue', 'risk', 'risk', 'risk']);
    expect(res.plan.tasks.some(t => /Vendor SCADA/.test(t.name))).toBe(false);
    const made = await call('createRaid', { kind: 'risk', name: 'Cyber audit finds gaps', raid: { probability: 3, impact: 4 } });
    expect(data.issues.find(i => i.id === made.id).fields.labels).toEqual(['raid-risk']);
    expect(await call('createRaid', { kind: 'risk', name: 'x', raid: { probability: 9 } })).toMatchObject({ error: expect.stringMatching(/1 to 5/) });
    await call('updateRaid', { id: made.id, raid: { probability: 5, impact: 5, mitigation: 'Pentest early' } });
    expect((await call('getPlan')).raid.find(r => r.id === made.id)).toMatchObject({ probability: 5, mitigation: 'Pentest early' });
  });
  it('reloads the RAID log alone, with one search limited to RAID labels and types', async () => {
    const { call, jira } = setup(), { raid } = await call('getPlan'), search = jira.search, jqls = [];
    jira.search = q => (jqls.push(q.jql), search(q));
    expect((await call('getRaid')).raid).toEqual(raid);
    expect(jqls).toHaveLength(1);
    expect(jqls[0]).toMatch(/labels in \("raid-risk".*"change-request"\)/);
  });
  it('shows predecessors from other projects as fixed tasks and never writes them', async () => {
    const { service, ctx } = setup(), res = await service.handle('getPlan', { ...ctx, projectId: '10001' });
    const ext = res.plan.tasks.find(t => t.external);
    expect(ext).toMatchObject({ key: 'ADMS-12', mode: 'manual' });
    expect(changeCount(changes(res.plan, res.plan, schedule(res.plan)))).toBe(0);
  });
  it('reads all external predecessors, past the 100 a Jira search returns with fields', async () => {
    const { service, ctx, data } = setup(), to = data.issues.find(i => i.fields.project?.id === '10001' && !i.fields.labels?.length).id;
    for (let n = 0; n < 150; n++) { const id = String(data.next++); data.issues.push({ id, key: 'ADMS-' + (900 + n), fields: { project: { id: DEMO_PROJECT }, summary: 'Upstream ' + n } }); data.links.push({ id: String(data.next++), from: id, to, type: 'Blocks' }); }
    const res = await service.handle('getPlan', { ...ctx, projectId: '10001' });
    expect(res.plan.tasks.filter(t => /^Upstream/.test(t.name))).toHaveLength(150);
  });
  it('keeps scenarios, approvals and the audit log', async () => {
    const { call, service, ctx } = setup();
    const { scenario } = await call('saveScenario', { scenario: { name: 'Two more testers', cmds: [{ kind: 'set', id: '10101', field: 'duration', value: 960 }], status: 'submitted' } });
    expect((await call('getScenario', { id: scenario.id })).scenario.cmds).toHaveLength(1);
    expect(await service.handle('decideScenario', { ...ctx, canAdmin: async () => false }, { id: scenario.id, decision: 'approved' })).toMatchObject({ error: expect.any(String) });
    expect((await call('decideScenario', { id: scenario.id, decision: 'approved' })).scenarios[0].status).toBe('approved');
    await call('appendAudit', { summary: 'Saved 2 issues', changes: [{ key: 'ADMS-6', field: 'finish', from: '2026-12-08', to: '2026-12-14' }] });
    expect((await call('getAudit', {})).entries[0]).toMatchObject({ by: 'me', changes: [{ key: 'ADMS-6' }] });
  });
  it('drops the oldest published and rejected scenarios past 100, and says so when the list is still too large', async () => {
    const { call, store } = setup(), k = 'p:' + DEMO_PROJECT + ':scenarios', note = 'x'.repeat(1000);
    const closed = Array.from({ length: 200 }, (_, i) => ({ id: 'c' + i, name: 'Old ' + i, by: 'me', at: '2026-01-01T00:00:00.000Z', decidedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), status: i % 2 ? 'published' : 'rejected', count: 1, note }));
    await store.set(k, closed); await store.set('p:' + DEMO_PROJECT + ':scenario:c0', { cmds: [] });
    const { scenarios } = await call('saveScenario', { scenario: { name: 'New', cmds: [], note } });
    expect(scenarios).toHaveLength(101);
    expect(scenarios[0].id).toBe('c100');
    expect(await store.get('p:' + DEMO_PROJECT + ':scenario:c0')).toBeUndefined();
    await store.set(k, [...closed, ...closed].map((x, i) => ({ ...x, id: 'd' + i, status: 'draft' })));
    expect(await call('saveScenario', { scenario: { name: 'New', cmds: [], note } })).toMatchObject({ error: expect.stringMatching(/too large/) });
  });
  it('returns worklogs, records gate decisions and reads several projects', async () => {
    const { call } = setup();
    const { actuals } = await call('getActuals');
    expect(actuals.length).toBeGreaterThan(5);
    expect(actuals[0]).toMatchObject({ accountId: expect.stringMatching(/^u\d$/), minutes: expect.any(Number) });
    const gate = (await call('getPlan')).plan.tasks.find(t => t.name === 'Design approved');
    expect((await call('decideGate', { id: gate.id, decision: 'approved' })).gate.status).toBe('approved');
    expect((await call('getPlan')).plan.tasks.find(t => t.id === gate.id).gate.status).toBe('approved');
    const { projects } = await call('getProjectsData', { ids: ['10000', '10001', '99999'] });
    expect(projects.map(p => p.id)).toEqual(['10000', '10001']);
    // The SCADA integration test waits for an ADMS task: the portfolio lists it.
    expect(projects[0].external).toEqual([]);
    expect(projects[1].external).toEqual([expect.objectContaining({ from: expect.any(String), type: 'FS' })]);
    expect(projects[0].plan.tasks.some(t => t.id === projects[1].external[0].from)).toBe(true);
  });
  it('reads the worklogs of issues with many of them a few at a time, all of them', async () => {
    const { call, data, jira } = setup(), busy = data.issues.filter(i => i.fields.project?.id === DEMO_PROJECT && !i.fields.labels?.length).slice(0, 8);
    for (const i of busy) { i.worklogs = Array.from({ length: 25 }, (_, n) => ({ id: i.id + '-' + n, author: { accountId: 'u1' }, started: '2026-11-20T09:00:00.000+0000', timeSpentSeconds: 3600 })); i.fields.timespent = 25 * 3600; }
    const worklogs = jira.worklogs;
    let now = 0, most = 0;
    jira.worklogs = async id => { most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 5)); now--; return worklogs(id); };
    const { actuals } = await call('getActuals');
    expect(most).toBe(5);
    for (const i of busy) expect(actuals.filter(a => a.issueId === i.id)).toHaveLength(25);
  });
  it('returns worklogs a page of issues per call, so a mature plan never runs past a call\'s time', async () => {
    const { call, data } = setup();
    for (let i = 0; i < 150; i++) data.issues.push({ id: String(60000 + i), key: 'ADMS-' + (2000 + i), fields: { summary: 'Logged ' + i, labels: [], timespent: 3600 }, worklogs: [{ id: 'w' + i, author: { accountId: 'u1' }, started: '2026-11-20T09:00:00.000+0000', timeSpentSeconds: 3600 }] });
    const first = await call('getActuals'), second = await call('getActuals', { pageToken: first.nextPageToken });
    expect(first.nextPageToken).toBeTruthy();
    expect(second.nextPageToken).toBeUndefined();
    expect([...first.actuals, ...second.actuals].filter(a => a.issueId >= '60000')).toHaveLength(150);
    expect(await call('getActuals', { pageToken: 7 })).toMatchObject({ error: expect.stringMatching(/page/) });
  });
  it('keeps the change history per day, still reads the old monthly values and keeps a day added at the same moment', async () => {
    const { call, store } = setup(), k = 'p:' + DEMO_PROJECT + ':audit-months', day = new Date().toISOString().slice(0, 10);
    await store.set(k, ['2026-10']); await store.set('p:' + DEMO_PROJECT + ':audit:2026-10', [{ summary: 'old' }]);
    // Another call adds its day right after this one wrote the list it had read.
    const set = store.set;
    store.set = async (key, v) => { await set(key, v); if (key === k && !v.includes('2026-10-31')) await set(key, ['2026-10', '2026-10-31']); };
    await call('appendAudit', { summary: 'new' });
    store.set = set;
    const audit = await call('getAudit', {});
    expect(audit.months).toEqual(['2026-10', '2026-10-31', day]);
    expect(audit.entries[0]).toMatchObject({ summary: 'new' });
    expect((await call('getAudit', { month: '2026-10' })).entries).toEqual([{ summary: 'old' }]);
  });
  it('keeps every entry of a busy day: a full day of change history (bytes, which Croatian letters take two of) continues in a second part', async () => {
    const { call, store } = setup(), day = new Date().toISOString().slice(0, 10), k = 'p:' + DEMO_PROJECT + ':audit:' + day;
    const old = Array.from({ length: 600 }, (_, i) => ({ at: '2026-11-01T00:00:00.000Z', by: 'me', summary: 'Promjena ' + i + ' ' + 'čćšžđ'.repeat(50), changes: [] }));
    expect(JSON.stringify(old).length).toBeLessThan(230 * 1024);
    await store.set(k, old);
    await Promise.all([call('appendAudit', { summary: 'nova' }), call('appendAudit', { summary: 'druga' })]);
    expect(await store.get(k)).toHaveLength(600);
    const { entries } = await call('getAudit', { month: day });
    expect(entries).toHaveLength(602);
    expect(entries.slice(0, 2).map(e => e.summary).sort()).toEqual(['druga', 'nova']);
  });
  it('splits the resource directory by size, so people with many absences still fit in storage', async () => {
    const { store, call } = setup();
    const absences = Array.from({ length: 300 }, (_, i) => ({ from: isoAdd('2027-01-01', i), to: isoAdd('2027-01-01', i), reason: 'leave' }));
    const resources = Array.from({ length: 150 }, (_, i) => ({ id: 'r' + i, name: 'Person ' + i, absences }));
    expect((await call('saveResources', { resources, rev: 0 })).resources).toHaveLength(150);
    const chunks = [...store.m].filter(([k]) => /^org:resources:\d+$/.test(k));
    expect(chunks.length).toBeGreaterThan(1);
    for (const [, v] of chunks) expect(JSON.stringify(v).length).toBeLessThan(240 * 1024);
  });
  it('limits the resource directory and rates by role', async () => {
    const { store, service, ctx } = setup();
    const { demoOrg } = await import('../src/demo.js'), org = demoOrg();
    await store.set('org:settings', { managers: ['boss'], finance: [], portfolio: [] });
    const user = { ...ctx, isSiteAdmin: async () => false };
    expect(await service.handle('saveResources', user, { resources: org.resources })).toMatchObject({ error: expect.stringMatching(/resource managers/) });
    const boss = { ...user, accountId: 'boss' };
    expect((await service.handle('saveResources', boss, { resources: org.resources, rev: 0 })).resources[0].rates.length).toBe(2);
    expect((await service.handle('getOrg', user, {})).resources[0].rates).toEqual([]);
    expect(await service.handle('saveResources', boss, { resources: [{ id: 'x', name: 'X', skills: [{ skill: 'A', level: 9 }] }] })).toMatchObject({ error: expect.stringMatching(/level/) });
  });
  it('gives app managers, by account id or Jira group, a Jira admin\'s rights and every project\'s settings; others get nothing new', async () => {
    const { service, ctx, data } = setup(), nobody = { ...ctx, canAdmin: async () => false, isSiteAdmin: async () => false, groups: async () => ['staff'] };
    const byId = { ...nobody, accountId: 'u5' }, byGroup = { ...nobody, accountId: 'g1', groups: async () => ['staff', 'pmo'] };
    const access = { managers: [], finance: [], portfolio: [], appManagers: ['u5'], appManagerGroups: ['pmo'] };
    expect(await service.handle('saveOrgSettings', nobody, { settings: access })).toMatchObject({ error: expect.stringMatching(/administrators and app managers/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { appManagers: 'u5' } })).toMatchObject({ error: expect.stringMatching(/account ids/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { appManagers: Array.from({ length: 51 }, (_, i) => 'u' + i) } })).toMatchObject({ error: expect.stringMatching(/up to 50/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { appManagers: ['<b>'] } })).toMatchObject({ error: expect.stringMatching(/account ids/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { appManagerGroups: [' ', 'x'.repeat(256)] } })).toMatchObject({ error: expect.stringMatching(/group names/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { appManagerGroups: [7] } })).toMatchObject({ error: expect.stringMatching(/group names/) });
    expect((await service.handle('saveOrgSettings', ctx, { settings: access })).settings).toMatchObject({ appManagers: ['u5'], appManagerGroups: ['pmo'] });
    for (const who of [byId, byGroup]) {
      expect((await service.handle('getOrg', who, {})).roles).toMatchObject({ siteAdmin: true, manageResources: true, seeCosts: true, managePortfolio: true });
      expect((await service.handle('saveSettings', who, { settings: { showPage: true } })).settings.showPage).toBe(true);
      expect(data.projectProperties[DEMO_PROJECT]['pmplanner-page']).toEqual({ enabled: true });
      expect((await service.handle('getSettings', who, {})).canAdmin).toBe(true);
    }
    expect((await service.handle('getOrg', nobody, {})).roles.siteAdmin).toBe(false);
    expect(await service.handle('saveSettings', nobody, { settings: { showPage: false } })).toMatchObject({ error: expect.stringMatching(/administrators/) });
    // A manager edits the managers list itself, and one taken off it loses the rights.
    expect((await service.handle('saveOrgSettings', byGroup, { settings: { ...access, appManagers: [] } })).settings.appManagers).toEqual([]);
    expect(await service.handle('saveSettings', byId, { settings: { showPage: false } })).toMatchObject({ error: expect.stringMatching(/administrators/) });
  });
  it('takes access lists as Jira people or groups: names and unknown ids are refused, names come back for display', async () => {
    const { service, ctx } = setup(), user = { ...ctx, accountId: 'u3', isSiteAdmin: async () => false, canAdmin: async () => false, groups: async () => ['finance-team'] };
    expect(await service.handle('saveOrgSettings', ctx, { settings: { finance: ['Ana Horvat'] } })).toMatchObject({ error: expect.stringMatching(/Finance viewers are up to 200 Jira account ids/) });
    expect(await service.handle('saveOrgSettings', ctx, { settings: { finance: ['u2', 'u404'] } })).toMatchObject({ error: 'Not Jira users, remove them: u404.' });
    expect((await service.handle('getOrg', user, {})).roles.seeCosts).toBe(false);
    await service.handle('saveOrgSettings', ctx, { settings: { finance: ['u2'], financeGroups: ['finance-team'] } });
    expect((await service.handle('getOrg', user, {})).roles).toMatchObject({ seeCosts: true, manageResources: false });
    expect((await service.handle('getOrg', ctx, {})).names).toEqual({ u2: 'Marko Babić' });
  });
  it('keeps both of two booking requests or baselines saved at the same moment', async () => {
    const { call } = setup(), { rev } = await call('getPlan');
    const ask = n => call('requestBooking', { booking: { resource: 'u2', project: 'ADMS', from: '2027-01-0' + n, to: '2027-01-0' + n, units: 50 } });
    await Promise.all([ask(4), ask(5)]);
    expect((await call('getOrg')).bookings.filter(b => b.from >= '2027-01-04')).toHaveLength(2);
    const base = name => call('saveBaseline', { name, rows: [['10000', '2026-12-01', '2026-12-02', 960, 0]], rev });
    await Promise.all([base('A'), base('B')]);
    expect((await call('getPlan')).baselines.map(b => b.name).sort()).toEqual(['A', 'B']);
  });
  it('shows the app only in the projects of the portfolio\'s programs: added projects get the plan tab, removed ones lose it', async () => {
    const { call, data, store } = setup(), prop = (id, k) => data.projectProperties?.[id]?.[k];
    await store.set('org:available-projects', ['10001']); // marked before, no longer in a program
    const program = projects => ({ rev: (P += 1) - 1, nodes: [{ id: 'n1', name: 'Grid', kind: 'program', parent: null, projects, priority: 500 }] });
    let P = 0;
    await call('savePortfolio', { portfolio: program([DEMO_PROJECT]) });
    expect([prop(DEMO_PROJECT, 'pmplanner-available'), prop(DEMO_PROJECT, 'pmplanner-page')]).toEqual([{ enabled: true }, { enabled: true }]);
    expect((await call('getSettings')).settings.showPage).toBe(true);
    expect(prop('10001', 'pmplanner-available')).toEqual({ enabled: false });
    await call('savePortfolio', { portfolio: program([]) });
    expect([prop(DEMO_PROJECT, 'pmplanner-available'), prop(DEMO_PROJECT, 'pmplanner-page')]).toEqual([{ enabled: false }, { enabled: false }]);
    expect(await store.get('org:available-projects')).toEqual([]);
  });
  it('warns about a project Jira refused and tries it again on the next portfolio save', async () => {
    const { call, jira, store } = setup(), set = jira.setProjectProperty, nodes = [{ id: 'n1', name: 'Grid', kind: 'program', parent: null, projects: [DEMO_PROJECT], priority: 500 }];
    jira.setProjectProperty = async () => { throw new Error('Jira refused it.'); };
    expect((await call('savePortfolio', { portfolio: { rev: 0, nodes } })).warning).toMatch(/could not be turned on in 1 projects/);
    expect(await store.get('org:available-projects')).toEqual([]);
    jira.setProjectProperty = set;
    expect((await call('savePortfolio', { portfolio: { rev: 1, nodes } })).warning).toBeUndefined();
    expect(await store.get('org:available-projects')).toEqual([DEMO_PROJECT]);
  });
  it('lets a Jira project\'s admins see its costs, with the rates of the people planned in it only', async () => {
    const { call, service, ctx } = setup(), { demoOrg } = await import('../src/demo.js'), org = demoOrg();
    await call('saveResources', { resources: org.resources, rev: 0 });
    const projectAdmin = { ...ctx, accountId: 'pa', isSiteAdmin: async () => false, canAdmin: async () => true }, member = { ...projectAdmin, canAdmin: async () => false };
    const res = await service.handle('getPlan', projectAdmin, {}), used = new Set(res.plan.tasks.flatMap(t => (t.assignments ?? []).map(a => a.resource)));
    expect(res.roles).toMatchObject({ seeCosts: true, costScope: 'project', manageResources: false });
    expect(res.resources.filter(r => used.has(r.id)).every(r => r.rates.length)).toBe(true);
    expect(res.resources.filter(r => !used.has(r.id) && r.rates.length)).toEqual([]);
    expect((await service.handle('getPlan', member, {})).roles.seeCosts).toBe(false);
    // On the portfolio page (no project) the same person sees no costs.
    expect((await service.handle('getOrg', { ...projectAdmin, projectId: undefined }, {})).roles.seeCosts).toBe(false);
  });
  it('reads a project with a baseline on the portfolio page, where there is no current project to be admin of', async () => {
    const { call, service, ctx } = setup(), { rev } = await call('getPlan');
    await call('saveBaseline', { name: 'B1', rows: [['10000', '2026-12-01', '2026-12-02', 960, 500]], rev });
    const portfolio = { ...ctx, projectId: undefined, isSiteAdmin: async () => false, canAdmin: async () => { throw new Error('Jira: the project undefined does not exist.'); } };
    const { projects } = await service.handle('getProjectsData', portfolio, { ids: [DEMO_PROJECT] });
    expect(projects).toHaveLength(1);
    expect(projects[0].baseline[0]).toHaveLength(4); // no cost: the portfolio shows costs by site-wide role
  });
  it('asks Jira once per call, and not at all for groups while no group is listed', async () => {
    const { service, ctx, store } = setup(), groups = vi.fn(async () => []), isSiteAdmin = vi.fn(async () => false);
    await store.set('org:settings', { managers: [], finance: [], portfolio: [], appManagers: [], appManagerGroups: [] });
    await service.handle('getOrg', { ...ctx, isSiteAdmin, groups }, {});
    expect([isSiteAdmin.mock.calls.length, groups.mock.calls.length]).toEqual([1, 0]);
    await store.set('org:settings', { managers: [], finance: [], portfolio: [], appManagers: [], appManagerGroups: ['pmo'] });
    await service.handle('getOrg', { ...ctx, isSiteAdmin, groups }, {});
    expect(groups).toHaveBeenCalledTimes(1);
  });
  it('refuses a directory or portfolio save from an older revision, so one manager does not drop another\'s change', async () => {
    const { call, store } = setup(), { demoOrg } = await import('../src/demo.js'), org = demoOrg();
    await store.set('org:resources', { chunks: 1 }); await store.set('org:resources:0', org.resources); await store.set('org:portfolio', org.portfolio); // stored before revisions
    const a = await call('getOrg'), b = await call('getOrg');
    expect(a.resourcesRev).toBe(0);
    const saved = await call('saveResources', { resources: a.resources.slice(1), rev: a.resourcesRev });
    expect(saved.resourcesRev).toBe(1);
    expect(await call('saveResources', { resources: [...b.resources, { id: 'new', name: 'New' }], rev: b.resourcesRev })).toMatchObject({ code: 'stale', error: expect.stringMatching(/Someone else.*Reload/) });
    expect(await call('saveResources', { resources: b.resources })).toMatchObject({ code: 'stale' });
    expect((await call('getOrg')).resources).toHaveLength(org.resources.length - 1);
    const p1 = (await call('getPortfolio')).portfolio, p2 = (await call('getPortfolio')).portfolio;
    expect(p1.rev).toBe(0);
    expect((await call('savePortfolio', { portfolio: { ...p1, demand: [] } })).portfolio.rev).toBe(1);
    expect(await call('savePortfolio', { portfolio: { ...p2, objectives: [] } })).toMatchObject({ code: 'stale' });
    expect((await call('getPortfolio')).portfolio).toMatchObject({ rev: 1, demand: [], objectives: org.portfolio.objectives });
  });
});

describe('issue action', () => {
  it('adds an excluded issue back to the plan and keeps its other planning data', async () => {
    const { call } = setup(), res = await call('getPlan'), t = res.plan.tasks.find(x => x.name === 'Hypercare');
    await save(call, res.rev, res.plan, apply(res.plan, { kind: 'set', id: t.id, field: 'excluded', value: true }).plan);
    expect((await call('getPlan')).plan.tasks.find(x => x.id === t.id).excluded).toBe(true);
    await call('includeIssue', { id: t.id });
    const back = (await call('getPlan')).plan.tasks.find(x => x.id === t.id);
    expect(back).toMatchObject({ excluded: false, duration: t.duration, assignments: t.assignments });
    expect(await call('includeIssue', { id: '99999' })).toMatchObject({ error: expect.stringMatching(/not in this project/) });
  });
});

describe('issue panel', () => {
  it('reads only its issue, named by the Forge context, within the plan\'s project', async () => {
    const { service, ctx, jira, data } = setup(), res = await service.handle('getPlan', ctx);
    const link = res.plan.links[0], t = res.plan.tasks.find(x => x.id === link.to), pred = res.plan.tasks.find(x => x.id === link.from);
    const search = vi.spyOn(jira, 'search');
    const one = await service.handle('getIssue', { ...ctx, issueId: t.id });
    expect(search).toHaveBeenCalledTimes(1);
    expect(one.task).toMatchObject({ id: t.id, name: t.name });
    expect(one.waitsFor.map(l => l.key)).toContain(pred.key);
    const other = data.issues.find(i => i.fields.project?.id === '10001');
    expect((await service.handle('getIssue', { ...ctx, issueId: other.id })).task).toBeNull();
    expect(await service.handle('getIssue', ctx)).toMatchObject({ error: expect.stringMatching(/issue/) });
  });
});

describe('JQL fields', () => {
  it('publishes Schedule status and Total slack with each saved issue', async () => {
    const { call, data } = setup(), res = await call('getPlan'), t = res.plan.tasks.find(x => x.name === 'Network model design');
    await save(call, res.rev, res.plan, apply(res.plan, { kind: 'set', id: t.id, field: 'deadline', value: '2026-11-30' }).plan);
    expect(data.issues.find(i => i.id === t.id).fields).toMatchObject({ 'pm-schedule-status': 'Late', 'pm-total-slack': expect.any(Number) });
    const again = await call('getPlan');
    expect(changeCount(changes(again.plan, again.plan, schedule(again.plan)))).toBe(0);
  });
});

describe('background sync', () => {
  it('republishes a plan after a change in Jira, only when the project opted in', async () => {
    const { call, data, service } = setup(), res = await call('getPlan');
    const design = res.plan.tasks.find(t => t.name === 'Network model design'), review = res.plan.tasks.find(t => t.name === 'Design review');
    // Someone links a new predecessor in Jira: the 15-day configuration now waits for design review.
    const cfg = res.plan.tasks.find(t => t.name === 'Configure outage management');
    data.links.push({ id: '999', from: review.id, to: cfg.id, type: 'Blocks' });
    await service.noteChange('10000');
    expect((await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced).toEqual([]); // not opted in
    await call('saveSettings', { settings: { autoSync: true } });
    await service.noteChange('10000');
    const { synced } = await service.syncDue({ now: Date.now() + SYNC_QUIET });
    expect(synced[0]).toMatchObject({ id: '10000', updated: 0 }); // the new link does not move it (already later)
    // A change that moves dates: the design task becomes longer in its property (e.g. edited by another tool).
    data.issues.find(i => i.id === design.id).properties.pmplanner.duration += 5 * 480;
    await service.noteChange('10000');
    const again = (await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced[0];
    expect(again.updated).toBeGreaterThan(3);
    const after = await call('getPlan');
    expect(changeCount(changes(after.plan, after.plan, schedule(after.plan)))).toBe(0);
    expect(after.rev).toBe(res.rev + 1);
    expect((await call('getAudit', {})).entries[0]).toMatchObject({ by: 'app', summary: expect.stringMatching(/Background sync/) });
    // Nothing changed since: the next hourly run skips it.
    expect((await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced).toEqual([]);
  });
  it('waits while the plan is still changing, so it never takes over a save in progress', async () => {
    const { call, service } = setup();
    await call('saveSettings', { settings: { autoSync: true } });
    await service.noteChange(DEMO_PROJECT);
    expect((await service.syncDue({ now: Date.now() })).synced).toEqual([]);
    expect((await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced).toHaveLength(1);
  });
  it('keeps the changed marker of a change made while the sync ran', async () => {
    const { call, service, store, jira } = setup(), k = 'p:' + DEMO_PROJECT + ':dirty';
    await call('saveSettings', { settings: { autoSync: true } });
    await store.set(k, 1);
    const search = jira.search;
    jira.search = async q => { await store.set(k, 2); jira.search = search; return search(q); }; // an edit in Jira while the sync reads the plan
    await service.syncDue({ now: Date.now() + SYNC_QUIET });
    expect(await store.get(k)).toBe(2);
    expect((await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced).toHaveLength(1);
    expect(await store.get(k)).toBeUndefined();
  });
});

describe('load shared between plans', () => {
  it('publishes a plan\'s load at its revision and shows it to other plans from today on', async () => {
    const { call, service, store, ctx } = setup(), { rev } = await call('getPlan');
    expect((await call('publishLoad', { rev: rev + 1, key: 'ADMS', runs: {} })).code).toBe('stale');
    expect((await call('publishLoad', { rev, key: 'ADMS', runs: { ana: [['2030-01-02', '2030-01-01', 60]] } })).error).toMatch(/not valid/);
    const runs = { ana: [['2020-01-01', '2020-01-03', 480], ['2030-01-01', '2030-01-04', 240]] };
    expect(await call('publishLoad', { rev, key: 'ADMS', runs })).toEqual({ ok: true });
    expect((await call('getLoadElsewhere')).loads).toEqual([]); // not its own
    const other = { ...ctx, projectId: '10001' };
    expect((await service.handle('getLoadElsewhere', other)).loads).toEqual([{ key: 'ADMS', runs: { ana: [['2030-01-01', '2030-01-04', 240]] } }]);
    expect(await store.get('load:projects')).toEqual([DEMO_PROJECT]);
  });
  it('background sync publishes too, keeping the key', async () => {
    const { call, service, store } = setup(), { rev } = await call('getPlan');
    await call('publishLoad', { rev, key: 'ADMS', runs: {} });
    await call('saveSettings', { settings: { autoSync: true } });
    await service.noteChange(DEMO_PROJECT);
    await service.syncDue({ now: Date.now() + SYNC_QUIET });
    expect((await store.get('p:' + DEMO_PROJECT + ':load')).key).toBe('ADMS');
  });
});

describe('booking requests', () => {
  it('lets resource managers decide and whoever asked withdraw', async () => {
    const { service, ctx, store } = setup();
    await store.set('org:settings', { managers: ['boss'], finance: [], portfolio: [] });
    const as = id => ({ ...ctx, accountId: id, isSiteAdmin: async () => false }), call = (who, name, p) => service.handle(name, as(who), p);
    const req = async () => (await call('pm', 'requestBooking', { booking: { resource: 'u3', project: 'ADMS', from: '2027-01-04', to: '2027-01-08', units: 50 } })).booking;
    const a = await req();
    expect(await call('other', 'decideBooking', { id: a.id, decision: 'approved' })).toMatchObject({ error: expect.stringMatching(/resource managers/) });
    expect(await call('pm', 'decideBooking', { id: a.id, decision: 'approved' })).toMatchObject({ error: expect.stringMatching(/withdraw your own/) });
    expect(await call('other', 'decideBooking', { id: a.id, decision: 'cancelled' })).toMatchObject({ error: expect.any(String) });
    expect((await call('boss', 'decideBooking', { id: a.id, decision: 'approved' })).bookings[0]).toMatchObject({ status: 'approved', decidedBy: 'boss' });
    expect((await call('pm', 'decideBooking', { id: a.id, decision: 'cancelled' })).bookings[0].status).toBe('cancelled');
    expect(await call('boss', 'decideBooking', { id: a.id, decision: 'approved' })).toMatchObject({ error: expect.stringMatching(/withdrawn/) });
    expect((await call('pm', 'getOrg')).me).toBe('pm');
  });
  it('makes room past 3,000 bookings by dropping finished, rejected and withdrawn ones, never ones still in effect', async () => {
    const { service, ctx, store } = setup(), b = (i, status, to = '2099-12-31') => ({ id: 'b' + i, resource: 'u1', project: 'ADMS', from: '2026-01-01', to, units: 10, by: 'pm', at: '2026-01-01T00:00:00.000Z', status });
    const list = Array.from({ length: 3000 }, (_, i) => b(i, i % 2 ? 'requested' : 'approved'));
    list[1500] = b(1500, 'rejected'); list[2000] = b(2000, 'approved', '2026-01-31');
    await store.set('org:bookings', { chunks: 1 }); await store.set('org:bookings:0', list);
    const ask = () => service.handle('requestBooking', ctx, { booking: { resource: 'u2', from: '2027-01-04', to: '2027-01-08', units: 50 } });
    await ask();
    let ids = (await service.handle('getOrg', ctx)).bookings.map(x => x.id);
    expect(ids).toHaveLength(3000);
    expect(ids).toContain('b0'); expect(ids).toContain('b2000'); expect(ids).not.toContain('b1500');
    await ask();
    ids = (await service.handle('getOrg', ctx)).bookings.map(x => x.id);
    expect(ids).toHaveLength(3000); expect(ids).not.toContain('b2000');
    expect(await ask()).toMatchObject({ error: expect.stringMatching(/in effect/) });
  });
});

describe('audit fixes', () => {
  it('refuses shared views whose formula column names are not plain words (they render as HTML)', async () => {
    const { call } = setup(), view = f => ({ name: 'V', columns: ['text'], formulas: [{ name: f, expr: '1' }] });
    expect(await call('saveSharedViews', { views: [view('<img src=x onerror=alert(1)>')] })).toMatchObject({ error: expect.stringMatching(/letters, digits/) });
    expect(await call('saveSharedViews', { views: [{ name: 'V', columns: ['f:<b>'] }] })).toMatchObject({ error: expect.stringMatching(/letters, digits/) });
    expect((await call('saveSharedViews', { views: [view('Tight slack')] })).sharedViews).toHaveLength(1);
  });
  it('keeps the Jira due date of an unplanned issue without a start date', () => {
    // 2026-12-18 is a Friday: a weekend due date moves to the last working day before it.
    const settings = { ...demoSettings(), projectStart: '2026-01-05' };
    const plan = { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan([{ id: '1', key: 'A-1', fields: { summary: 'a', duedate: '2026-12-18' } }], settings) };
    expect(schedule(plan).byId.get('1').finishDate).toBe('2026-12-18');
  });
  it('keeps the type and lag of predecessors the saver cannot see', () => {
    const settings = demoSettings(), preds = { 999: { type: 'SS', lag: 60 } };
    const issues = [{ id: '1', key: 'A-1', fields: { summary: 'a', issuelinks: [{ id: '9', type: { name: 'Blocks' }, inwardIssue: { id: '999' } }] }, properties: { pmplanner: { v: 1, parent: null, order: 1, duration: 480, preds } } }];
    const plan = { projectStart: settings.projectStart, calendar: settings.calendar, ...toPlan(issues, settings) };
    expect(changes(plan, plan, schedule(plan)).update[0].property.preds).toEqual(preds);
  });
  it('needs the save right to add an issue back to a plan that requires approval', async () => {
    const { call, store } = setup({ admin: false }), t = (await call('getPlan')).plan.tasks[0];
    await store.set('p:' + DEMO_PROJECT + ':settings', { ...demoSettings(), requireApproval: true });
    expect(await call('includeIssue', { id: t.id })).toMatchObject({ error: expect.stringMatching(/requires approval/) });
  });
  it('reads a big plan with one search for ids, then the issues in bulk', async () => {
    const { call, data, jira } = setup();
    for (let i = 0; i < 250; i++) data.issues.push({ id: String(50000 + i), key: 'ADMS-' + (900 + i), fields: { summary: 'Bulk ' + i, labels: [] } });
    const search = vi.spyOn(jira, 'search'), bulk = vi.spyOn(jira, 'issuesById'), res = await call('getPlan');
    expect(res.plan.tasks.filter(t => t.name.startsWith('Bulk '))).toHaveLength(250);
    expect(search.mock.calls.map(([q]) => q.fields)).toEqual([['id']]);
    expect(bulk.mock.calls.every(([ids]) => ids.length <= 100)).toBe(true);
  });
  it('syncs the plan synced longest ago first, so a short run does not always stop at the same plan', async () => {
    const { service, store } = setup();
    for (const [id, at] of [[DEMO_PROJECT, '2026-11-29T10:00:00.000Z'], ['10001', '2026-11-01T10:00:00.000Z']]) {
      await store.set('p:' + id + ':settings', { ...(await store.get('p:' + id + ':settings')), autoSync: true });
      await store.set('p:' + id + ':sync', { at });
      await store.set('p:' + id + ':dirty', 1);
    }
    await store.set('sync:projects', [DEMO_PROJECT, '10001']);
    expect((await service.syncDue({ now: Date.now() + SYNC_QUIET })).synced.map(s => s.id)).toEqual(['10001', DEMO_PROJECT]);
  });
  it('has no unsaved change after a stage gate decision (the property gets the gate key last)', async () => {
    const { call } = setup(), gate = (await call('getPlan')).plan.tasks.find(t => t.name === 'Requirements signed off');
    await call('decideGate', { id: gate.id, decision: 'approved' });
    const res = await call('getPlan');
    expect(changeCount(changes(res.plan, res.plan, schedule(res.plan)))).toBe(0);
  });
  it('writes the Project plan tab property as the user for project admins, as the app for app managers', async () => {
    const data = demoJira(), jira = createFakeJira(data), appJira = { setProjectProperty: vi.fn(async () => {}) }, user = vi.spyOn(jira, 'setProjectProperty');
    const store = memStore({ ['p:' + DEMO_PROJECT + ':settings']: demoSettings(), 'org:settings': { managers: [], finance: [], portfolio: [], appManagers: ['mgr'] } });
    const service = createService({ store, jira, appJira }), ctx = { projectId: DEMO_PROJECT, accountId: 'me', canAdmin: async () => true, isSiteAdmin: async () => false };
    await service.handle('saveSettings', ctx, { settings: { showPage: true } });
    expect([user.mock.calls.length, appJira.setProjectProperty.mock.calls.length]).toEqual([1, 0]);
    await service.handle('saveSettings', { ...ctx, accountId: 'mgr', canAdmin: async () => false }, { settings: { showPage: false } });
    expect([user.mock.calls.length, appJira.setProjectProperty.mock.calls.length]).toEqual([1, 1]);
  });
});

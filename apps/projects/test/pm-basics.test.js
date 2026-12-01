import { describe, it, expect } from 'vitest';
import { createService, adfText } from '../src/service.js';
import { createFakeJira } from '../src/fake-jira.js';
import { demoJira, demoSettings, demoSettings2, DEMO_PROJECT } from '../src/demo.js';
import { rebaseEdits } from '../src/save.js';
import { progressCommand } from '../src/scheduler/progress.js';
import { schedule } from '../src/scheduler/schedule.js';
import { apply } from '../src/scheduler/commands.js';

const memStore = init => { const m = new Map(Object.entries(init)); return { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), delete: async k => void m.delete(k), claim: async k => !m.has(k) && !!m.set(k, 1) }; };
const setup = (settings = {}) => {
  const data = demoJira(), jira = createFakeJira(data);
  const store = memStore({ ['p:' + DEMO_PROJECT + ':settings']: { ...demoSettings(), ...settings }, 'p:10001:settings': demoSettings2() });
  const service = createService({ store, jira }), ctx = { projectId: DEMO_PROJECT, accountId: 'me', canAdmin: async () => true, isSiteAdmin: async () => true };
  const call = async (name, p) => { const r = await service.handle(name, ctx, p); if (r?.error) throw new Error(r.error); return r; };
  const mine = data.issues.find(i => String(i.fields.project?.id ?? DEMO_PROJECT) === String(DEMO_PROJECT)), other = data.issues.find(i => i.fields.project?.id && String(i.fields.project.id) !== String(DEMO_PROJECT));
  return { data, call, mine, other };
};

describe('notes and comments', () => {
  it('reads the description and newest comments as text, and adds comments', async () => {
    const { call, mine } = setup();
    mine.fields.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Line one' }, { type: 'hardBreak' }, { type: 'text', text: 'two' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }] }] };
    await call('addComment', { id: mine.id, text: 'first' });
    await call('addComment', { id: mine.id, text: 'second\nline' });
    const n = await call('getNotes', { id: mine.id });
    expect(n.description).toBe('Line one\ntwo\nitem');
    expect(n.comments.map(c => c.text)).toEqual(['second\nline', 'first']);
  });
  it('refuses issues of other projects and empty comments', async () => {
    const { call, mine, other } = setup();
    expect(other).toBeTruthy();
    await expect(call('getNotes', { id: other.id })).rejects.toThrow(/not in this project/);
    await expect(call('addComment', { id: mine.id, text: '  ' })).rejects.toThrow(/comment/);
    expect(adfText(null)).toBe('');
  });
});

describe('telling people about new dates', () => {
  it('comments on moved issues only when the project turned it on', async () => {
    const off = setup(), item = { id: off.mine.id, from: { start: '2026-12-01', due: '2026-12-05' }, to: { start: '2026-12-01', due: '2026-12-09' } };
    expect(await off.call('noticeDateChanges', { items: [item] })).toEqual({ sent: 0, failed: [] });
    expect(off.mine.comments).toBeUndefined();
    const on = setup({ notifyDateChanges: true });
    expect((await on.call('noticeDateChanges', { items: [{ ...item, id: on.mine.id }] })).sent).toBe(1);
    expect(adfText(on.mine.comments[0].body).trim()).toBe('Planned dates changed in the project plan: finish 2026-12-05 → 2026-12-09.');
    await expect(on.call('noticeDateChanges', { items: [{ ...item, id: on.other.id }] })).rejects.toThrow(/not in this project/);
  });
});

const base = () => ({ projectStart: '2026-11-30', calendar: { week: [0, 480, 480, 480, 480, 480, 0], dayStart: 480, dayMinutes: 480, holidays: [] }, links: [], tasks: [
  { id: '1', name: 'A', parent: null, order: 1, duration: 480 * 5, mode: 'auto', progress: 0 },
  { id: '2', name: 'B', parent: null, order: 2, duration: 480 * 2, mode: 'auto', progress: 0 },
  { id: '3', name: 'C', parent: null, order: 3, duration: 480 * 10, mode: 'auto', progress: 0 }] });

describe('merging when someone else saved first', () => {
  it('puts my edits on their plan when we changed different tasks', () => {
    const loaded = base(), log = [{ kind: 'set', id: '1', field: 'name', value: 'Mine' }];
    const current = apply(loaded, log[0]).plan, fresh = apply(loaded, { kind: 'set', id: '2', field: 'duration', value: 480 }).plan;
    const r = rebaseEdits({ loaded, fresh, current, log });
    expect(r.ok).toBe(true);
    expect(r.plan.tasks.map(t => [t.name, t.duration])).toEqual([['Mine', 2400], ['B', 480], ['C', 4800]]);
  });
  it('stops when we both changed a task, or a link between tasks I changed', () => {
    const loaded = base(), log = [{ kind: 'set', id: '1', field: 'duration', value: 960 }], current = apply(loaded, log[0]).plan;
    expect(rebaseEdits({ loaded, fresh: apply(loaded, { kind: 'set', id: '1', field: 'name', value: 'Theirs' }).plan, current, log })).toEqual({ ok: false, conflicts: ['1'] });
    expect(rebaseEdits({ loaded, fresh: apply(loaded, { kind: 'link', from: '1', to: '3' }).plan, current, log }).conflicts).toEqual(['1']);
  });
  it('stops when the history does not explain my plan', () => {
    const loaded = base(), current = apply(loaded, { kind: 'set', id: '1', field: 'duration', value: 960 }).plan;
    expect(rebaseEdits({ loaded, fresh: loaded, current, log: [] })).toMatchObject({ ok: false, error: 'history' });
  });
});

describe('update progress to a date', () => {
  it('sets planned % complete, only upwards, leaving done and summary tasks alone', () => {
    const plan = base();
    plan.links = [{ from: '1', to: '2', type: 'FS', lag: 0 }];
    plan.tasks[2].progress = 80; // ahead of plan: kept
    const r = schedule(plan);
    // A runs Mon 30 Nov – Fri 4 Dec, B Mon 7 – Tue 8 Dec, C from 30 Nov for two weeks.
    const { cmd, count } = progressCommand(plan, r, '2026-12-07');
    expect(count).toBe(2);
    expect(cmd.cmds).toEqual([{ kind: 'set', id: '1', field: 'progress', value: 100 }, { kind: 'set', id: '2', field: 'progress', value: 50 }]);
    plan.tasks[0].done = true;
    expect(progressCommand(plan, r, '2026-12-07', new Set(['1'])).count).toBe(0);
  });
});

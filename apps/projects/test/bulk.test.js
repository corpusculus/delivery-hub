import { describe, it, expect } from 'vitest';
import { bulkCommand } from '../src/bulk.js';
import { apply } from '../src/scheduler/commands.js';
import { schedule } from '../src/scheduler/schedule.js';
import { demoSettings } from '../src/demo.js';

const D = 480;
// Phase (summary) > A, B; C at the top; Dev 1 is a placeholder left from an import.
const plan = () => ({
  projectStart: '2026-12-01', calendar: demoSettings().calendar, links: [],
  tasks: [
    { id: 'p', name: 'Phase', parent: null, order: 1, duration: 0 },
    { id: 'a', name: 'A', parent: 'p', order: 1, duration: 2 * D, progress: 0, assignments: [{ resource: 'file:Dev 1', units: 100, role: 'primary' }] },
    { id: 'b', name: 'B', parent: 'p', order: 2, duration: 4 * D, progress: 0, assignments: [{ resource: 'u1', units: 100, role: 'primary' }, { resource: 'file:Dev 1', units: 50, role: 'contributor' }] },
    { id: 'c', name: 'C', parent: null, order: 2, duration: D }
  ]
});
const run = (p, ids, edit) => { const { cmd, count } = bulkCommand(p, ids, edit, schedule(p)); return { next: apply(p, cmd).plan, count }; };
const task = (p, id) => p.tasks.find(t => t.id === id);

describe('edit selected tasks', () => {
  it('replaces a placeholder with a person everywhere, merging when the person is already on the task', () => {
    const { next, count } = run(plan(), ['c'], { people: { replace: { from: 'file:Dev 1', to: 'u2', all: true } } });
    expect(count).toBe(2);
    expect(task(next, 'a').assignments).toEqual([{ resource: 'u2', units: 100, role: 'primary' }]);
    expect(task(next, 'b').assignments).toEqual([{ resource: 'u1', units: 100, role: 'primary' }, { resource: 'u2', units: 50, role: 'contributor' }]);
    const merged = run(plan(), ['b'], { people: { replace: { from: 'file:Dev 1', to: 'u1' } } }).next;
    expect(task(merged, 'b').assignments).toEqual([{ resource: 'u1', units: 150, role: 'primary' }]);
    expect(task(merged, 'a').assignments[0].resource).toBe('file:Dev 1'); // not selected, not "all"
  });

  it('adds and removes a person on the selection only; the first person left is primary', () => {
    const { next } = run(plan(), ['a', 'c'], { people: { add: { resource: 'u3', units: 50 }, remove: 'file:Dev 1' } });
    expect(task(next, 'a').assignments).toEqual([{ resource: 'u3', units: 50, role: 'primary' }]);
    expect(task(next, 'c').assignments).toEqual([{ resource: 'u3', units: 50, role: 'primary' }]);
    expect(task(next, 'b').assignments).toHaveLength(2);
  });

  it('sets duration, start no earlier than, mode and progress; summaries are left to their subtasks', () => {
    const p = plan(), { next, count } = run(p, ['p', 'a', 'c'], { duration: 3 * D, snet: '2026-12-10', mode: 'manual', progress: 40 });
    expect(count).toBe(2);
    expect(task(next, 'a')).toMatchObject({ duration: 3 * D, snet: '2026-12-10', mode: 'manual', start: schedule(p).byId.get('a').startDate, progress: 40 });
    expect(task(next, 'p')).toEqual(task(p, 'p'));
    expect(task(run(next, ['a'], { snet: null, mode: 'auto' }).next, 'a')).toMatchObject({ snet: null, mode: 'auto' });
  });

  it('moves the selection under a parent, keeping their order; a selected subtask moves with its parent', () => {
    const { next } = run(plan(), ['b', 'a', 'c'], { parent: 'c' });
    expect(['a', 'b'].map(id => task(next, id).parent)).toEqual(['c', 'c']);
    expect(task(next, 'a').order).toBeLessThan(task(next, 'b').order);
    const top = run(plan(), ['p', 'a'], { parent: null }).next;
    expect(task(top, 'a').parent).toBe('p');
    expect(bulkCommand(plan(), ['p'], { parent: 'a' }).count).toBe(0); // not under its own subtask
  });

  it('sets deadline and priority, on summaries too', () => {
    const { next, count } = run(plan(), ['p', 'c'], { deadline: '2026-12-20', priority: 800 });
    expect(count).toBe(2);
    expect(task(next, 'p')).toMatchObject({ deadline: '2026-12-20', priority: 800 });
    expect(task(run(next, ['p'], { deadline: null }).next, 'p').deadline).toBeNull();
  });

  it('links the selected tasks in outline order, skipping summaries and pairs already linked', () => {
    const p = { ...plan(), links: [{ from: 'b', to: 'a', type: 'FS', lag: 0 }] };
    const { next } = run(p, ['c', 'p', 'a', 'b'], { link: true });
    expect(next.links.map(l => l.from + '>' + l.to).sort()).toEqual(['b>a', 'b>c']);
  });

  it('excludes Jira issues and removes new tasks, a summary with its subtasks', () => {
    const p = plan();
    p.tasks.push({ id: 'new:x', name: 'New', parent: null, order: 3, duration: 480, progress: 0 });
    const { next, count } = run(p, ['p', 'new:x'], { exclude: true });
    expect(count).toBe(4);
    expect(['p', 'a', 'b'].map(id => task(next, id).excluded)).toEqual([true, true, true]);
    expect(task(next, 'new:x')).toBeUndefined();
    expect(task(next, 'c').excluded).toBeUndefined();
  });

  it('is one undoable edit', () => {
    const p = plan(), { cmd } = bulkCommand(p, ['a', 'b'], { progress: 10, parent: 'c' }, schedule(p)), r = apply(p, cmd);
    expect(apply(r.plan, r.undo).plan).toEqual(p);
  });
});

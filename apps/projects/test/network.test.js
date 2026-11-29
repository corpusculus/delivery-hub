import { describe, it, expect } from 'vitest';
import { layout, NODE } from '../src/scheduler/network.js';
import { schedule } from '../src/scheduler/schedule.js';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';

const D = 480;
const plan = (tasks, links) => ({ projectStart: '2026-11-30', calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, parent: null, ...t })), links });
const FS = (from, to) => ({ from, to, type: 'FS', lag: 0 });

describe('network layout', () => {
  it('lays a diamond out in three columns, skipping summaries and excluded tasks', () => {
    const p = plan([{ id: 's' }, { id: 'a', parent: 's' }, { id: 'c' }, { id: 'b', duration: 3 * D }, { id: 'd' }, { id: 'x', excluded: true }],
      [FS('a', 'b'), FS('a', 'c'), FS('b', 'd'), FS('c', 'd'), FS('a', 'd'), FS('x', 'd')]);
    const n = layout(p, schedule(p));
    const at = Object.fromEntries(n.nodes.map(x => [x.id, [x.col, x.row]]));
    expect(at).toEqual({ a: [0, 0], b: [1, 0], c: [1, 1], d: [2, 0] });
    expect(n.nodes.find(x => x.id === 'c')).toMatchObject({ x: NODE.w + NODE.gapX, y: NODE.h + NODE.gapY });
    expect(n.width).toBe(3 * NODE.w + 2 * NODE.gapX);
    expect(n.height).toBe(2 * NODE.h + NODE.gapY);
    const crit = Object.fromEntries(n.edges.map(e => [e.from + e.to, e.critical]));
    expect(crit).toEqual({ ab: true, ac: false, bd: true, cd: false, ad: true });
  });

  it('places unlinked tasks in column 0 by start and survives a loop', () => {
    const p = plan([{ id: 'b', snet: '2026-12-01' }, { id: 'a' }, { id: 'c' }, { id: 'e' }], [FS('c', 'e'), FS('e', 'c')]);
    const n = layout(p, schedule(p));
    expect(n.nodes.filter(x => x.col === 0).map(x => x.id)).toEqual(['a', 'c', 'b']); // the loop is broken at c
    expect(n.nodes.find(x => x.id === 'e').col).toBe(1);
    expect(n.nodes).toHaveLength(4);
    expect(layout(plan([], []), schedule(plan([], [])))).toMatchObject({ nodes: [], width: 0, height: 0 });
  });
});

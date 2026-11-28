import { describe, it, expect } from 'vitest';
import { DEFAULT_CALENDAR } from '../src/scheduler/calendar.js';
import { schedule } from '../src/scheduler/schedule.js';
import { simulate } from '../src/scheduler/montecarlo.js';

const D = 480, MON = '2026-11-30';
const plan = (tasks, links = []) => ({ projectStart: MON, calendar: DEFAULT_CALENDAR, tasks: tasks.map((t, i) => ({ order: i, duration: D, ...t })), links });
const chain = plan([{ id: 'a', duration: 5 * D }, { id: 'b', duration: 5 * D, range: { low: 80, high: 200 } }, { id: 'm', milestone: true }],
  [{ from: 'a', to: 'b', type: 'FS' }, { from: 'b', to: 'm', type: 'FS' }]);

describe('simulate', () => {
  it('is deterministic for a seed and orders its percentiles', () => {
    const r = simulate(chain, { runs: 200, seed: 7 });
    expect(simulate(chain, { runs: 200, seed: 7 })).toEqual(r);
    const { p50, p80, p90 } = r.finish;
    expect(p50 <= p80 && p80 <= p90).toBe(true);
    expect(r.milestones.get('m')).toEqual({ p50, p80, p90 });
    expect(r.histogram.reduce((n, h) => n + h.count, 0)).toBe(200);
    expect(simulate(chain, { runs: 200, seed: 8 }).histogram).not.toEqual(r.histogram);
  });
  it('gives the deterministic finish for a zero-width range or done tasks', () => {
    const det = schedule(chain).finishDate, flat = { ...chain, tasks: chain.tasks.map(t => ({ ...t, range: undefined })) };
    const r = simulate(flat, { runs: 50, range: { low: 100, high: 100 } });
    expect(r.finish).toEqual({ p50: det, p80: det, p90: det, mean: det });
    expect(r.histogram).toEqual([{ date: det, count: 50 }]);
    expect(simulate({ ...chain, tasks: chain.tasks.map(t => ({ ...t, done: true })) }, { runs: 20 }).finish.p90).toBe(det);
  });
  it('rates a sole chain fully critical and parallel branches in between', () => {
    expect([...simulate(chain, { runs: 50 }).criticality.values()]).toEqual([1, 1, 1]);
    const par = simulate(plan([{ id: 'a', duration: 5 * D }, { id: 'b', duration: 5 * D }]), { runs: 200 }).criticality;
    for (const id of ['a', 'b']) expect(par.get(id)).toBeGreaterThan(0.2), expect(par.get(id)).toBeLessThan(0.8);
  });
});

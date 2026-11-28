// Monte Carlo schedule risk: sample leaf durations, reschedule, read finish-date percentiles and criticality.
import { schedule } from './schedule.js';

/** Seeded PRNG in [0, 1) so a given seed always gives the same simulation. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Inverse-CDF sample of a triangular distribution (min a, mode c, max b). */
function triangular(u, a, c, b) {
  if (b <= a) return c;
  const f = (c - a) / (b - a);
  return u < f ? a + Math.sqrt(u * (b - a) * (c - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - c));
}

const pick = (sorted, p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];

/**
 * Run `runs` schedules with non-done leaf durations drawn from triangular(low% · d, d, high% · d), using each task's
 * `range` or the default. Returns { runs, finish: { p50, p80, p90, mean }, milestones: Map(id → { p50, p80, p90 }),
 * criticality: Map(id → share of runs critical), histogram: [{ date, count }] }; dates are ISO.
 */
export function simulate(plan, { runs = 500, seed = 1, range = { low: 90, high: 130 }, today, absences } = {}) {
  const live = plan.tasks.filter(t => !t.excluded), parents = new Set(live.map(t => t.parent));
  const varied = live.filter(t => !parents.has(t.id) && !t.milestone && !t.done && t.statusCategory !== 'done');
  const milestones = new Set(live.filter(t => t.milestone).map(t => t.id));
  const rand = mulberry32(seed), finishes = [], minutes = [], ms = new Map(), crit = new Map();
  let cal, start;
  for (let i = 0; i < runs; i++) {
    const durations = new Map(varied.map(t => {
      const d = t.duration ?? 0, r = t.range ?? range;
      return [t.id, Math.round(triangular(rand(), d * r.low / 100, d, d * r.high / 100))];
    }));
    const res = schedule({ ...plan, tasks: plan.tasks.map(t => (durations.has(t.id) ? { ...t, duration: durations.get(t.id) } : t)) }, { today, absences });
    cal = res.cal; start = res.start;
    finishes.push(res.finishDate); minutes.push(res.finish);
    for (const [id, row] of res.byId) {
      if (row.summary) continue;
      if (row.critical) crit.set(id, (crit.get(id) ?? 0) + 1); else if (!crit.has(id)) crit.set(id, 0);
      if (milestones.has(id)) (ms.get(id) ?? ms.set(id, []).get(id)).push(row.finishDate);
    }
  }
  if (!runs) return { runs, finish: null, milestones: new Map(), criticality: new Map(), histogram: [] };
  finishes.sort();
  const pcts = list => ({ p50: pick(list, 0.5), p80: pick(list, 0.8), p90: pick(list, 0.9) });
  const histogram = [];
  for (const date of finishes) histogram.at(-1)?.date === date ? histogram.at(-1).count++ : histogram.push({ date, count: 1 });
  const mean = Math.round(minutes.reduce((a, b) => a + b, 0) / runs);
  return {
    runs,
    finish: { ...pcts(finishes), mean: mean > start ? cal.finishDateOf(mean) : plan.projectStart },
    milestones: new Map([...ms].map(([id, list]) => [id, pcts(list.sort())])),
    criticality: new Map([...crit].map(([id, n]) => [id, n / runs])),
    histogram,
  };
}

// Resource load, overallocation, leveling and staffing recommendations. Day granularity on the project calendar.
// A resource: { id, name, accountId?, generic?, role, skills: [{ skill, level 1–5 }], units (max %, default 100),
//               rates: [{ from: ISO, rate }], absences: [{ from, to, reason }] }.
import { schedule } from './schedule.js';

const DAY = 86400000;
const isoAdd = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);

/** Map resource id → Set of absent dates. Long ranges are capped at two years. */
export function absenceMap(resources) {
  const out = new Map();
  for (const r of resources ?? []) {
    const set = new Set();
    for (const a of r.absences ?? []) for (let d = a.from, n = 0; d <= (a.to ?? a.from) && n < 731; d = isoAdd(d, 1), n++) set.add(d);
    out.set(r.id, set);
  }
  return out;
}

/** Working minutes of [start, finish) that fall on each date: [[iso, minutes], …]. */
export function spread(cal, start, finish, startDate, finishDate) {
  if (finish <= start) return [];
  return cal.days(startDate, finishDate).map(([d]) => { const [a, b] = cal.bounds(d); return [d, Math.max(0, Math.min(b, finish) - Math.max(a, start))]; }).filter(x => x[1] > 0);
}

/** Minutes a person can give this plan on a date: none when away; an approved booking's share; else max units less what other plans take. */
function capacityOn(r, d, minutes, away, { taken, booked } = {}) {
  if (away?.has(d)) return 0;
  const units = r.units ?? 100, share = booked?.get(r.id)?.get(d);
  if (share) return minutes * Math.min(share, units) / 100;
  // Generic placeholders ("an engineer") are not the same person in two plans.
  return Math.max(0, minutes * units / 100 - (r.generic ? 0 : taken?.get(r.id)?.get(d) ?? 0));
}

/**
 * What a plan tells other plans: { resource id: [[from, to, minutes per working day]] } from `from` (default the project start).
 * A run joins working days with the same minutes, so it spans the weekends between them.
 */
export function publishedLoad(plan, result, from) {
  const ids = [...new Set(plan.tasks.filter(t => !t.external).flatMap(t => (t.assignments ?? []).map(a => a.resource)))];
  const start = from && from > plan.projectStart ? from : plan.projectStart, out = {};
  if (!ids.length || start > result.finishDate) return out;
  const load = resourceLoad(plan, result, ids.map(id => ({ id })), { from: start }), work = new Set(result.cal.days(start, result.finishDate).filter(([, m]) => m > 0).map(([d]) => d));
  for (const [id, r] of load.rows) {
    const runs = [];
    load.days.forEach((d, i) => {
      if (!work.has(d)) return;
      const m = Math.round(r.demand[i]), last = runs.at(-1);
      if (last && last[2] === m) last[1] = d; else runs.push([d, d, m]);
    });
    const busy = runs.filter(x => x[2] > 0);
    if (busy.length) out[id] = busy;
  }
  return out;
}

/**
 * What other plans take of each person, for resourceLoad() and level() of this plan.
 * `loads` = [{ key, runs }] published by other plans (publishedLoad), `bookings` = booking requests, `own` = this project's key.
 * Another project takes the larger of its planned load and its approved bookings: a booking reserves time before it is planned.
 * Returns { taken: Map(resource → Map(date → minutes)), booked: Map(resource → Map(date → units %)) }, booked = this project's approved bookings.
 */
export function availability(cal, { loads = [], bookings = [], own } = {}) {
  const add = (map, res, d, m) => { if (!map.has(res)) map.set(res, new Map()); const x = map.get(res); x.set(d, (x.get(d) ?? 0) + m); };
  const each = (from, to, fn) => { for (let d = from, n = 0; d <= to && n < 731; d = isoAdd(d, 1), n++) fn(d); };
  const projects = new Map(), of = k => { if (!projects.has(k)) projects.set(k, { planned: new Map(), booked: new Map() }); return projects.get(k); };
  loads.forEach((l, i) => { const p = of(l.key || '#' + i); for (const [res, runs] of Object.entries(l.runs ?? {})) for (const [f, t, m] of runs) each(f, t, d => add(p.planned, res, d, m)); });
  const booked = new Map();
  for (const b of bookings) {
    if (b.status !== 'approved') continue;
    if (b.project === own) each(b.from, b.to, d => add(booked, b.resource, d, b.units));
    else each(b.from, b.to, d => { const [x, y] = cal.bounds(d); add(of(b.project).booked, b.resource, d, (y - x) * b.units / 100); });
  }
  const taken = new Map();
  for (const { planned, booked: res } of projects.values())
    for (const id of new Set([...planned.keys(), ...res.keys()])) {
      const a = planned.get(id) ?? new Map(), b = res.get(id) ?? new Map();
      for (const d of new Set([...a.keys(), ...b.keys()])) add(taken, id, d, Math.max(a.get(d) ?? 0, b.get(d) ?? 0));
    }
  return { taken, booked };
}

/**
 * Before approving a booking: the most that other projects take of its person on any working day of it, in % of the day.
 * `loads` and `bookings` as for availability(); the booking's own project and the booking itself are left out.
 */
export function takenDuring(cal, booking, { loads = [], bookings = [] } = {}) {
  const { taken } = availability(cal, { loads: loads.filter(l => l.key !== booking.project), bookings: bookings.filter(b => b.id !== booking.id), own: booking.project });
  let peak = 0;
  for (const [d, m] of cal.days(booking.from, booking.to)) if (m) peak = Math.max(peak, (taken.get(booking.resource)?.get(d) ?? 0) / m * 100);
  return Math.round(peak);
}

/**
 * Demand and capacity per resource and day between `from` and `to`. `taken` and `booked` come from availability().
 * Returns { days: [iso], rows: Map(resource id → { demand, capacity, elsewhere (minutes other plans take): number[], tasks: Map(dayIndex → [{ id, minutes }]) }) }.
 */
export function resourceLoad(plan, result, resources, { from, to, taken, booked } = {}) {
  const cal = result.cal, absent = absenceMap(resources);
  from ??= plan.projectStart; to ??= result.finishDate;
  const days = cal.days(from, to), index = new Map(days.map(([d], i) => [d, i])), rows = new Map();
  for (const r of resources) {
    const away = absent.get(r.id);
    rows.set(r.id, { demand: days.map(() => 0), capacity: days.map(([d, m]) => capacityOn(r, d, m, away, { taken, booked })), elsewhere: days.map(([d, m]) => (m && !r.generic ? taken?.get(r.id)?.get(d) ?? 0 : 0)), tasks: new Map() });
  }
  for (const t of plan.tasks) {
    const row = result.byId.get(t.id);
    if (!row || row.summary || !t.assignments?.length) continue;
    for (const [d, minutes] of spread(cal, row.start, row.finish, row.startDate, row.finishDate)) {
      const i = index.get(d);
      if (i === undefined) continue;
      for (const a of t.assignments) {
        const r = rows.get(a.resource);
        if (!r || absent.get(a.resource)?.has(d)) continue;
        const m = minutes * a.units / 100;
        r.demand[i] += m;
        if (!r.tasks.has(i)) r.tasks.set(i, []);
        r.tasks.get(i).push({ id: t.id, minutes: m });
      }
    }
  }
  return { days: days.map(([d]) => d), rows };
}

/** Over-allocated stretches: [{ resource, from, to, peak (% of capacity) }]. */
export function overallocations(load) {
  const out = [];
  for (const [resource, r] of load.rows) {
    let open = null;
    r.demand.forEach((m, i) => {
      const over = m > r.capacity[i] + 0.5;
      const pct = r.capacity[i] ? Math.round(m / r.capacity[i] * 100) : Infinity;
      if (over && !open) open = { resource, from: load.days[i], to: load.days[i], peak: pct };
      else if (over) { open.to = load.days[i]; open.peak = Math.max(open.peak, pct); }
      else if (open) { out.push(open); open = null; }
    });
    if (open) out.push(open);
  }
  return out;
}

/** Demand and capacity summed per bucket ('week' → Monday date, 'month' → YYYY-MM). */
export function bucketLoad(load, unit = 'week') {
  const key = d => (unit === 'month' ? d.slice(0, 7) : isoAdd(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7)));
  const buckets = [...new Set(load.days.map(key))], at = new Map(buckets.map((b, i) => [b, i])), rows = new Map();
  for (const [id, r] of load.rows) {
    const demand = buckets.map(() => 0), capacity = buckets.map(() => 0), elsewhere = buckets.map(() => 0);
    load.days.forEach((d, i) => { demand[at.get(key(d))] += r.demand[i]; capacity[at.get(key(d))] += r.capacity[i]; elsewhere[at.get(key(d))] += r.elsewhere?.[i] ?? 0; });
    rows.set(id, { demand, capacity, elsewhere });
  }
  return { buckets, rows };
}

/**
 * Resource leveling: a deterministic serial heuristic. Tasks are placed in link order; when a resource would be over capacity,
 * the task waits for the next day. Who waits: lower project priority, then lower task priority, then more slack, then later start.
 * Manual, must-start/finish, done and started tasks never move. With `taken`/`booked` (availability()) people have only
 * what other plans leave them. Returns { delays: Map(task id → minutes), unresolved: [{ resource, date }] }.
 */
export function level(plan, resources, { today, absences, taken, booked } = {}) {
  const base = { ...plan, tasks: plan.tasks.map(t => (t.levelDelay ? { ...t, levelDelay: 0 } : t)) };
  const result = schedule(base, { today, absences }), cal = result.cal;
  const byId = new Map(base.tasks.map(t => [t.id, t])), cap = new Map(resources.map(r => [r.id, r])), away = absenceMap(resources);
  const leaves = [...result.byId.entries()].filter(([, r]) => !r.summary).map(([id]) => id);
  const leafSet = new Set(leaves), links = plan.links.filter(l => leafSet.has(l.from) && leafSet.has(l.to));
  const preds = new Map(leaves.map(id => [id, []])), succs = new Map(leaves.map(id => [id, []]));
  for (const l of links) { preds.get(l.to).push(l); succs.get(l.from).push(l); }
  const fixed = t => t.done || (t.progress ?? 0) > 0 || t.mode === 'manual' || ['MSO', 'MFO'].includes(t.constraint?.type) || t.external;
  const rank = id => { const t = byId.get(id), r = result.byId.get(id); return [-(t.projectPriority ?? 500), -(t.priority ?? 500), r.start, -r.ts, id]; };
  const cmp = (a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
  const used = new Map(); // resource → Map(date → minutes)
  const capacity = (res, d) => { const [a, b] = cal.bounds(d); return capacityOn(cap.get(res) ?? { id: res }, d, b - a, away.get(res), { taken, booked }); };
  const free = (res, d) => capacity(res, d) - (used.get(res)?.get(d) ?? 0);
  const S = new Map(), F = new Map(), delays = new Map(), unresolved = [];
  const indeg = new Map(leaves.map(id => [id, preds.get(id).length]));
  const ready = leaves.filter(id => !indeg.get(id));
  while (ready.length) {
    ready.sort(cmp);
    const id = ready.shift(), t = byId.get(id), r = result.byId.get(id), span = r.finish - r.start;
    let es = r.start;
    if (!fixed(t)) {
      let byLinks = result.start;
      for (const l of preds.get(id)) {
        const v = l.type === 'FS' ? F.get(l.from) + l.lag : l.type === 'SS' ? S.get(l.from) + l.lag : l.type === 'FF' ? F.get(l.from) + l.lag - span : S.get(l.from) + l.lag - span;
        byLinks = Math.max(byLinks, v);
      }
      // Delays only push predecessors later, so the unleveled start is the floor set by constraints and the project start.
      const base = Math.max(byLinks, r.start);
      es = base;
      const assigned = (t.assignments ?? []).filter(a => a.units > 0 && cap.has(a.resource));
      for (let guard = 0; assigned.length && span > 0 && guard < 1000; guard++) {
        const clash = spread(cal, es, es + span, cal.dateOf(es), cal.finishDateOf(es + span)).find(([d, m]) => assigned.some(a => m * a.units / 100 > free(a.resource, d) + 0.5));
        if (!clash) break;
        es = cal.bounds(clash[0])[1]; // try from the next day
      }
      if (es > base) delays.set(id, es - base);
    }
    S.set(id, es); F.set(id, es + span);
    for (const [d, m] of spread(cal, es, es + span, cal.dateOf(es), span ? cal.finishDateOf(es + span) : cal.dateOf(es)))
      for (const a of t.assignments ?? []) { if (!used.has(a.resource)) used.set(a.resource, new Map()); used.get(a.resource).set(d, (used.get(a.resource).get(d) ?? 0) + m * a.units / 100); }
    for (const l of succs.get(id)) { indeg.set(l.to, indeg.get(l.to) - 1); if (!indeg.get(l.to)) ready.push(l.to); }
  }
  // Anything still over capacity (fixed tasks clashing) is reported, not hidden.
  for (const [res, days] of used) for (const [d, m] of days) if (m > capacity(res, d) + 0.5) unresolved.push({ resource: res, date: d });
  return { delays, unresolved };
}

/** Cost rate of a resource on a date (effective-dated rates; the latest one starting on or before the date). */
export function rateOn(resource, date) {
  let rate = 0;
  for (const r of [...(resource?.rates ?? [])].sort((a, b) => (a.from < b.from ? -1 : 1))) if (r.from <= date) rate = r.rate;
  return rate;
}

/**
 * Staffing suggestions for a task: who has the skill, is free in the task's window, and costs less.
 * `need` = { skill?, role? }. Returns [{ resource, score, free (% of window), level, rate, reasons[] }] best first.
 */
export function recommend(resources, load, window, need = {}) {
  const i0 = load.days.indexOf(window.from), i1 = load.days.indexOf(window.to);
  const rates = resources.map(r => rateOn(r, window.from)).filter(x => x > 0), maxRate = Math.max(1, ...rates);
  return resources.filter(r => !r.generic && (!need.role || r.role === need.role)).map(r => {
    const row = load.rows.get(r.id), level = need.skill ? r.skills?.find(s => s.skill === need.skill)?.level ?? 0 : 3;
    let capacity = 0, demand = 0;
    if (row && i0 >= 0) for (let i = i0; i <= (i1 < 0 ? load.days.length - 1 : i1); i++) { capacity += row.capacity[i]; demand += row.demand[i]; }
    const freePct = capacity ? Math.max(0, Math.round((1 - demand / capacity) * 100)) : 0, rate = rateOn(r, window.from);
    const score = Math.round(level * 20 + freePct * 0.5 - (rate / maxRate) * 15);
    const reasons = [need.skill ? (level ? need.skill + ' level ' + level : 'no ' + need.skill + ' skill') : null, freePct + '% free in the task window', rate ? 'rate ' + rate + '/h' : null].filter(Boolean);
    return { resource: r.id, name: r.name, score, free: freePct, level, rate, reasons };
  }).filter(x => !need.skill || x.level > 0).sort((a, b) => b.score - a.score);
}

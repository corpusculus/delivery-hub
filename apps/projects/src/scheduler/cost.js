// Project financials: planned cost, actual cost from Jira worklogs, earned value, monthly cash flow and cost alerts.
// Task fields: assignments [{ resource, units %, billable (default true) }], costs [{ name, amount, kind 'fixed'|'material', date?, billable? }],
// budget?, estimate / spent (minutes). Resources: { id, accountId?, rates: [{ from, rate per hour }] }. Money is rounded to cents on output.
import { tree, outline } from './schedule.js';
import { spread, rateOn } from './resources.js';

const round = x => Math.round(x * 100) / 100;
const live = plan => plan.tasks.filter(t => !t.excluded);

/** Fill each summary with its own entry (if any) plus the sum of its children, deepest first, and 'project' with the top level. */
function rollup(tasks, map, zero, add) {
  const kids = tree(tasks), sum = (start, list) => list.reduce((s, k) => add(s, map.get(k.id) ?? zero()), start);
  for (const r of [...outline(tasks)].reverse()) if (r.summary) map.set(r.task.id, sum(map.get(r.task.id) ?? zero(), kids.get(r.task.id)));
  map.set('project', sum(map.get('project') ?? zero(), kids.get(null)));
  return map;
}

/** Planned cost items of a leaf task: [{ date, labor, fixed, minutes, billable }], labor time-phased per day at the rate on that day. */
function items(t, row, cal, resById) {
  const out = [];
  for (const [d, m] of spread(cal, row.start, row.finish, row.startDate, row.finishDate))
    for (const a of t.assignments ?? []) {
      const minutes = m * (a.units ?? 100) / 100;
      out.push({ date: d, labor: minutes / 60 * rateOn(resById.get(a.resource), d), fixed: 0, minutes, billable: a.billable !== false });
    }
  for (const c of t.costs ?? []) out.push({ date: c.date ?? row.startDate, labor: 0, fixed: c.amount ?? 0, minutes: 0, billable: c.billable !== false });
  return out;
}

const leaves = (plan, result) => live(plan).filter(t => result.byId.has(t.id) && !result.byId.get(t.id).summary);

/** Planned cost per task: Map(id | 'project' → { labor, fixed, total, work (minutes), billable, nonBillable }). Summaries sum their children. */
export function taskCosts(plan, result, resources) {
  const resById = new Map((resources ?? []).map(r => [r.id, r])), out = new Map();
  const zero = () => ({ labor: 0, fixed: 0, total: 0, work: 0, billable: 0, nonBillable: 0 });
  const add = (s, x) => ({ labor: s.labor + x.labor, fixed: s.fixed + x.fixed, total: s.total + x.total, work: s.work + x.work, billable: s.billable + x.billable, nonBillable: s.nonBillable + x.nonBillable });
  for (const t of leaves(plan, result))
    out.set(t.id, items(t, result.byId.get(t.id), result.cal, resById).reduce((s, i) => add(s, { labor: i.labor, fixed: i.fixed, total: i.labor + i.fixed, work: i.minutes, billable: i.billable ? i.labor + i.fixed : 0, nonBillable: i.billable ? 0 : i.labor + i.fixed }), zero()));
  rollup(live(plan), out, zero, add);
  for (const [id, c] of out) out.set(id, { labor: round(c.labor), fixed: round(c.fixed), total: round(c.total), work: Math.round(c.work), billable: round(c.billable), nonBillable: round(c.nonBillable) });
  return out;
}

/** Cost of one worklog at its author's rate on the worklog date; null when the author is not a known resource. */
const worklogCost = (byAccount, w) => (byAccount.has(w.accountId) ? w.minutes / 60 * rateOn(byAccount.get(w.accountId), w.date) : null);
// Imported hours name a generic resource by its id, so ids count too.
const accounts = resources => new Map((resources ?? []).flatMap(r => [[r.id, r], ...(r.accountId ? [[r.accountId, r]] : [])]));

/**
 * Actual cost from Jira worklogs [{ issueId, accountId, date, minutes }]: { byTask: Map(id | 'project' → { minutes, cost }), unknownAuthors }.
 * Unknown authors cost 0 and are listed. Worklogs on a summary issue count for it on top of its children's.
 */
export function actualCosts(plan, actuals, resources) {
  const byAccount = accounts(resources), ids = new Set(live(plan).map(t => t.id)), byTask = new Map(), unknown = new Set();
  const zero = () => ({ minutes: 0, cost: 0 }), add = (s, x) => ({ minutes: s.minutes + x.minutes, cost: s.cost + x.cost });
  for (const w of actuals ?? []) {
    const cost = worklogCost(byAccount, w);
    if (cost === null) unknown.add(w.accountId);
    // Worklogs on issues outside the plan still count for the project, so no money disappears.
    const id = ids.has(String(w.issueId)) ? String(w.issueId) : 'project';
    byTask.set(id, add(byTask.get(id) ?? zero(), { minutes: w.minutes ?? 0, cost: cost ?? 0 }));
  }
  rollup(live(plan), byTask, zero, add);
  for (const [id, a] of byTask) byTask.set(id, { minutes: a.minutes, cost: round(a.cost) });
  return { byTask, unknownAuthors: [...unknown] };
}

/** Finish EVM measures from bac/pv/ev/ac. */
function measures({ bac, pv, ev, ac }) {
  [bac, pv, ev, ac] = [bac, pv, ev, ac].map(round);
  const cpi = ac ? ev / ac : null, spi = pv ? ev / pv : null, etc = cpi ? (bac - ev) / cpi : bac - ev, eac = ac + etc;
  return { bac, pv, ev, ac, cv: round(ev - ac), sv: round(ev - pv), cpi, spi, etc: round(etc), eac: round(eac), vac: round(bac - eac) };
}

/**
 * Earned value at `statusDate` (ISO, required). `baseline`: Map(id → [id, startDate, finishDate, duration, cost?] (no cost: today's cost is the budget));
 * `costs`: taskCosts(); `actual`: actualCosts(). Returns { byTask: Map(id → m), project: m, noBaseline } where
 * m = { bac, pv, ev, ac, cv, sv, cpi, spi, etc, eac, vac }. Leaves are computed; summaries and the project sum their children.
 */
export function earnedValue(plan, result, { baseline, costs, actual, statusDate } = {}) {
  const cal = result.cal, raw = new Map();
  let noBaseline = false;
  for (const t of leaves(plan, result)) {
    const row = result.byId.get(t.id), b = baseline?.get(t.id), hasCost = b?.[4] != null;
    if (!hasCost) noBaseline = true;
    const bac = hasCost ? b[4] : costs?.get(t.id)?.total ?? 0;
    const work = cal.days(b?.[1] ?? row.startDate, b?.[2] ?? row.finishDate).filter(([, m]) => m > 0).map(([d]) => d);
    const share = work.length ? work.filter(d => d <= statusDate).length / work.length : +((b?.[2] ?? row.finishDate) <= statusDate);
    const fixedToDate = (t.costs ?? []).filter(c => (c.date ?? row.startDate) <= statusDate).reduce((s, c) => s + (c.amount ?? 0), 0);
    raw.set(t.id, { bac, pv: bac * share, ev: bac * (t.done ? 100 : t.progress ?? 0) / 100, ac: (actual?.byTask.get(t.id)?.cost ?? 0) + fixedToDate, fixed: fixedToDate });
  }
  const zero = () => ({ bac: 0, pv: 0, ev: 0, ac: 0, fixed: 0 }), add = (s, x) => ({ bac: s.bac + x.bac, pv: s.pv + x.pv, ev: s.ev + x.ev, ac: s.ac + x.ac, fixed: s.fixed + x.fixed });
  rollup(live(plan), raw, zero, add);
  // Summaries and the project take their worklog cost from actualCosts(), which also counts time logged on summary issues and on
  // issues outside the plan: the same actual cost as the monthly chart.
  const leafIds = new Set(leaves(plan, result).map(t => t.id));
  if (actual) for (const [id, m] of raw) if (!leafIds.has(id)) m.ac = (actual.byTask.get(id)?.cost ?? 0) + m.fixed;
  const byTask = new Map([...raw].filter(([id]) => id !== 'project').map(([id, m]) => [id, measures(m)]));
  return { byTask, project: measures(raw.get('project')), noBaseline };
}

const monthsBetween = (a, b) => {
  const out = [];
  for (let [y, m] = a.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= b; m === 12 ? (y++, m = 1) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`);
  return out;
};

/**
 * Cash flow per month from project start to finish (plus any month with actuals):
 * [{ month 'YYYY-MM', labor, fixed, planned, actual, cumulativePlanned, cumulativeActual }].
 * Actual = worklog cost; with `statusDate`, fixed costs dated on or before it count as actual too.
 */
export function monthly(plan, result, resources, { actuals, statusDate } = {}) {
  const resById = new Map((resources ?? []).map(r => [r.id, r])), byAccount = accounts(resources), at = new Map();
  const bucket = d => { const k = d.slice(0, 7); if (!at.has(k)) at.set(k, { labor: 0, fixed: 0, actual: 0 }); return at.get(k); };
  for (const m of monthsBetween(plan.projectStart.slice(0, 7), result.finishDate.slice(0, 7))) bucket(m);
  for (const t of leaves(plan, result))
    for (const i of items(t, result.byId.get(t.id), result.cal, resById)) {
      const b = bucket(i.date);
      b.labor += i.labor; b.fixed += i.fixed;
      if (i.fixed && statusDate && i.date <= statusDate) b.actual += i.fixed;
    }
  for (const w of actuals ?? []) bucket(w.date).actual += worklogCost(byAccount, w) ?? 0;
  let cp = 0, ca = 0;
  return [...at].sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, b]) => {
    cp += b.labor + b.fixed; ca += b.actual;
    return { month, labor: round(b.labor), fixed: round(b.fixed), planned: round(b.labor + b.fixed), actual: round(b.actual), cumulativePlanned: round(cp), cumulativeActual: round(ca) };
  });
}

/** Total budget: a task's budget counts unless an ancestor already has one (an epic's budget covers its stories). */
export function planBudget(plan) {
  const byId = new Map(live(plan).map(t => [t.id, t]));
  const covered = t => { for (let p = byId.get(t.parent), seen = new Set(); p && !seen.has(p.id); seen.add(p.id), p = byId.get(p.parent)) if (p.budget != null) return true; return false; };
  const list = [...byId.values()].filter(t => t.budget != null && !covered(t));
  return list.length ? list.reduce((s, t) => s + t.budget, 0) : null;
}

/** Cost and effort alerts: [{ severity 'high'|'medium', text, id? }]. `evm` is earnedValue(); `budget` overrides the task budgets. */
export function costAlerts({ evm, budget, plan }) {
  const out = [], p = evm?.project, fmt = x => x.toFixed(2);
  budget ??= plan ? planBudget(plan) : null;
  if (p?.cpi != null && p.cpi < 0.9) out.push({ severity: p.cpi < 0.8 ? 'high' : 'medium', text: `Cost performance index is ${fmt(p.cpi)}: the work done so far cost more than planned.` });
  if (p?.spi != null && p.spi < 0.9) out.push({ severity: 'medium', text: `Schedule performance index is ${fmt(p.spi)}: less work is done than planned by now.` });
  if (p && budget != null && p.eac > budget) out.push({ severity: 'high', text: `Estimate at completion ${fmt(p.eac)} exceeds the budget ${fmt(budget)}.` });
  // EAC = AC + (BAC − EV) / CPI is the CPI-trend forecast (equal to BAC / CPI).
  if (p?.cpi && p.bac > 0 && p.eac > p.bac * 1.1) out.push({ severity: 'medium', text: `At the current cost performance the project will finish ${Math.round((p.eac / p.bac - 1) * 100)}% over its planned cost (${fmt(p.eac)} vs ${fmt(p.bac)}).` });
  if (plan) {
    const parents = new Set(live(plan).map(t => t.parent).filter(x => x != null));
    for (const t of live(plan)) if (!parents.has(t.id) && t.estimate > 0 && t.spent > t.estimate * 1.1)
      out.push({ severity: 'medium', id: t.id, text: `${t.key ? t.key + ' ' : ''}${t.name ?? t.id}: actual effort exceeds estimate (${Math.round(t.spent / 60)}h logged vs ${Math.round(t.estimate / 60)}h estimated).` });
  }
  return out;
}

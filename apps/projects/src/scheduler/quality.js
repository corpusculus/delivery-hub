// Schedule quality (DCMA-14 inspired), traffic-light health and rule-based insights. Pure: plan + schedule result in, findings out.

const isDone = t => !!t.done || t.statusCategory === 'done';
const labelOf = t => t.key || t.name || t.id;
const list = ts => { const n = ts.map(labelOf); return n.length > 5 ? n.slice(0, 5).join(', ') + ' and ' + (n.length - 5) + ' more' : n.join(', '); };

/** Scheduled leaf tasks in outline order, the links between them and helpers shared by the checks. */
function context(plan, result) {
  const rows = (result.rows ?? []).filter(r => !r.summary && result.byId.get(r.task.id) && !r.task.excluded);
  const leaves = rows.map(r => r.task), ids = new Set(leaves.map(t => t.id));
  const links = plan.links.filter(l => ids.has(l.from) && ids.has(l.to) && l.from !== l.to);
  const hasPred = new Set(links.map(l => l.to)), hasSucc = new Set(links.map(l => l.from));
  const { cal } = result, day = cal.dayMinutes;
  // Working days from date b to date a (positive when a is later).
  const wd = (a, b) => (cal.toWorkEnd(a) - cal.toWorkEnd(b)) / day;
  return { leaves, links, hasPred, hasSucc, row: id => result.byId.get(id), day, wd, cal };
}

/**
 * Quality checks on scheduled leaf tasks. Returns [{ check, label, count, total, pct, threshold, pass, ids }];
 * pct and threshold are percentages (BEI: index × 100, pass when ≥ threshold). BEI is skipped without a baseline.
 */
export function scheduleQuality(plan, result, { today, baseline } = {}) {
  const { leaves, links, hasPred, hasSucc, row, day } = context(plan, result);
  const work = leaves.filter(t => !t.milestone);
  const check = (check, label, hits, total, threshold = 5) => {
    const linkHits = hits[0]?.from !== undefined, pct = total ? Math.round(hits.length / total * 1000) / 10 : 0;
    // Link checks count links but report the successor tasks.
    return { check, label, count: hits.length, total, pct, threshold, pass: pct <= threshold, ids: linkHits ? [...new Set(hits.map(l => l.to))] : hits.map(t => t.id) };
  };
  const ends = new Set([leaves[0]?.id, leaves.at(-1)?.id]);
  const lagged = links.map(l => ({ ...l, lag: l.lag ?? 0 }));
  const out = [
    check('logic', 'Missing logic', leaves.filter(t => !ends.has(t.id) && (!hasPred.has(t.id) || !hasSucc.has(t.id))), leaves.length),
    check('leads', 'Leads (negative lag)', lagged.filter(l => l.lag < 0), links.length),
    check('lags', 'Lags', lagged.filter(l => l.lag > 0), links.length),
    check('relationships', 'Non finish-to-start links', links.filter(l => (l.type ?? 'FS') !== 'FS'), links.length, 10),
    check('hardConstraints', 'Hard constraints', leaves.filter(t => ['MSO', 'MFO', 'SNLT', 'FNLT'].includes(t.constraint?.type)), leaves.length),
    check('highFloat', 'High float (> 44 days)', leaves.filter(t => row(t.id).ts > 44 * day), leaves.length),
    check('negativeFloat', 'Negative float', leaves.filter(t => row(t.id).ts < 0), leaves.length),
    check('longDuration', 'Long durations (> 44 days)', work.filter(t => (t.duration ?? 0) > 44 * day), work.length),
    check('missed', 'Missed tasks (overdue)', leaves.filter(t => today && !isDone(t) && row(t.id).finishDate < today), leaves.length),
    check('resources', 'No resources', work.filter(t => !(t.assignments ?? []).length), work.length),
  ];
  if (baseline?.size && today) {
    const due = leaves.filter(t => baseline.get(t.id)?.[2] && baseline.get(t.id)[2] <= today), done = leaves.filter(isDone);
    const bei = due.length ? done.length / due.length : 1;
    out.push({ check: 'bei', label: 'Baseline execution index', count: done.length, total: due.length, pct: Math.round(bei * 100), threshold: 95, pass: bei >= 0.95, ids: due.filter(t => !isDone(t)).map(t => t.id) });
  }
  return out;
}

export const DEFAULT_HEALTH_RULES = [
  { metric: 'spi', op: '<', value: 0.95, status: 'amber', label: 'Schedule performance (SPI) below 0.95' },
  { metric: 'spi', op: '<', value: 0.85, status: 'red', label: 'Schedule performance (SPI) below 0.85' },
  { metric: 'cpi', op: '<', value: 0.95, status: 'amber', label: 'Cost performance (CPI) below 0.95' },
  { metric: 'cpi', op: '<', value: 0.85, status: 'red', label: 'Cost performance (CPI) below 0.85' },
  { metric: 'overdueTasks', op: '>', value: 0, status: 'amber', label: 'Overdue tasks' },
  { metric: 'negativeSlackTasks', op: '>', value: 0, status: 'red', label: 'Tasks with negative slack' },
  { metric: 'lateMilestones', op: '>', value: 0, status: 'red', label: 'Late milestones' },
  { metric: 'highRisks', op: '>', value: 0, status: 'amber', label: 'Open high risks' },
];

const OPS = { '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };
const RANK = { green: 0, amber: 1, red: 2 };

/** Traffic light from metrics: the worst triggered rule wins; missing metrics are skipped. */
export function health(metrics, rules = DEFAULT_HEALTH_RULES) {
  let status = 'green';
  const reasons = [];
  for (const r of rules) {
    const v = metrics?.[r.metric];
    if (v == null || !OPS[r.op]?.(v, r.value)) continue;
    reasons.push(r.label);
    if (RANK[r.status] > RANK[status]) status = r.status;
  }
  return { status, reasons };
}

/** Plan-level numbers for health(). finishVarianceDays is in working days vs the baseline finish (positive = late), null without a baseline. */
export function planMetrics(plan, result, { today, baseline } = {}) {
  const { leaves, row, wd } = context(plan, result);
  const base = id => baseline?.get(id)?.[2];
  let w = 0, p = 0;
  for (const t of leaves) { const d = t.milestone ? 0 : t.duration ?? 0; w += d; p += d * (isDone(t) ? 100 : t.progress ?? 0); }
  const baseFinish = baseline?.size ? [...baseline.values()].map(b => b[2]).filter(Boolean).sort().at(-1) : null;
  return {
    overdueTasks: today ? leaves.filter(t => !isDone(t) && row(t.id).finishDate < today).length : 0,
    negativeSlackTasks: leaves.filter(t => row(t.id).ts < 0).length,
    lateMilestones: leaves.filter(t => t.milestone && ((t.deadline && row(t.id).finishDate > t.deadline) || (base(t.id) && wd(row(t.id).finishDate, base(t.id)) > 5))).length,
    criticalTasks: leaves.filter(t => row(t.id).critical).length,
    percentComplete: w ? Math.round(p / w) : 0,
    finishVarianceDays: baseFinish ? wd(result.finishDate, baseFinish) : null,
  };
}

const SEVERITY = { high: 0, medium: 1, low: 2 };
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/**
 * Deterministic rule-based findings, one per rule with every task it hits, high severity first.
 * `overallocations` are { resource, from, to, peak } items (resources.js); `cpi` comes from earned value.
 */
export function insights(plan, result, { today, baseline, overallocations = [], cpi } = {}) {
  const { leaves, hasPred, row, day, wd, cal } = context(plan, result);
  const open = leaves.filter(t => !isDone(t)), out = [];
  const add = (severity, kind, ts, text) => { if (ts.length) out.push({ severity, kind, text: text(list(ts)), ids: ts.map(t => t.id) }); };
  const base = id => baseline?.get(id);

  add('high', 'negative-slack', leaves.filter(t => row(t.id).ts < 0), n => 'Target completion date is at risk: ' + n + ' have negative slack.');
  add('high', 'critical-late', open.filter(t => row(t.id).critical && ((today && row(t.id).finishDate < today) || (base(t.id)?.[1] && row(t.id).startDate > base(t.id)[1]))),
    n => 'Downstream milestones may be affected: critical tasks ' + n + ' are overdue or started later than baselined.');
  add('high', 'deadline', leaves.filter(t => t.deadline && row(t.id).finishDate > t.deadline), n => 'Delivery risk: ' + n + ' finish after their deadline.');
  if (overallocations.length) {
    const res = [...new Set(overallocations.map(o => o.resource))], nameOf = id => plan.resources?.find(r => r.id === id)?.name ?? id;
    const peak = Math.max(...overallocations.map(o => o.peak));
    out.push({ severity: 'medium', kind: 'overallocation', text: 'Engineer is overbooked: ' + res.map(nameOf).join(', ') + (Number.isFinite(peak) ? ' (peak ' + peak + '%).' : ' (no time left on some days).'), ids: res });
  }
  add('medium', 'cost-overrun', leaves.filter(t => (t.spent ?? 0) > (t.estimate ?? Infinity)), n => 'Potential cost overrun: ' + n + ' have spent more than estimated.');
  if (today) {
    const soon = addDays(today, 14);
    add('medium', 'staffing', open.filter(t => !t.milestone && !(t.assignments ?? []).length && row(t.id).startDate >= today && row(t.id).startDate <= soon),
      n => 'Staffing risk: ' + n + ' start within 14 days with nobody assigned.');
  }
  add('medium', 'deterioration', leaves.filter(t => base(t.id)?.[2] && wd(row(t.id).finishDate, base(t.id)[2]) > 5), n => 'Schedule deterioration: ' + n + ' finish more than 5 working days later than baselined.');
  add('medium', 'milestone-risk', open.filter(t => t.milestone && row(t.id).ts < 5 * day), n => 'Milestone at risk: ' + n + ' have less than 5 days of slack.');
  if (today) {
    const now = cal.toWork(today);
    // Elapsed share of the planned span vs reported progress; a gap over 30 points predicts a late finish.
    add('medium', 'likely-late', open.filter(t => {
      const r = row(t.id), span = r.finish - r.start;
      if (span <= 0 || now <= r.start || !(t.statusCategory === 'indeterminate' || (t.progress ?? 0) > 0)) return false;
      return Math.min(100, (now - r.start) / span * 100) - (t.progress ?? 0) > 30;
    }), n => 'Likely to finish late: progress on ' + n + ' trails elapsed time by more than 30 points.');
  }
  if (cpi != null && cpi < 0.9) out.push({ severity: 'high', kind: 'cpi', text: 'Likely cost overrun: cost performance index is ' + cpi.toFixed(2) + '.', ids: [] });
  add('low', 'incomplete-logic', leaves.slice(1).filter(t => !hasPred.has(t.id)), n => 'Potentially incomplete schedule: ' + n + ' have no predecessor.');
  add('low', 'reporting', leaves.filter(t => t.statusCategory === 'indeterminate' && !(t.spent > 0)), n => 'Possible execution/reporting issue: ' + n + ' are in progress with no time logged.');
  return out.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
}

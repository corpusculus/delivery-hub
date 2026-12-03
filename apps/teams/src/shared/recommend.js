import { slotKinds } from './capacity.js';
import { dateStatus } from './model.js';

export const WORK_STREAMS = [
  ['', 'Use Jira work type'],
  ['project', 'Project work'],
  ['support', 'Customer support'],
  ['troubleshooting', 'Troubleshooting']
];
export const DEFAULT_CRITICAL_PRIORITIES = 'Blocker, Critical';

function workStream(model, task) {
  return model.types[task.type]?.workStream || (task.troubleshooting ? 'troubleshooting' : 'project');
}

function impact(priority) {
  if (/^(highest|blocker|critical|p1|severity 1)$/i.test(priority)) return 3;
  if (/^(high|major|p2|severity 2)$/i.test(priority)) return 2;
  return /^(low|lowest|minor|trivial|p[45])$/i.test(priority) ? 0 : 1;
}

function assess(model, state, plan) {
  const byId = new Map(state.tasks.map(task => [task.id, task]));
  const fixed = new Map(state.fixed.map(entry => [entry.taskId, entry]));
  const critical = new Set((model.settings.general.criticalPriorities ?? DEFAULT_CRITICAL_PRIORITIES)
    .split(',').map(name => name.trim().toLowerCase()).filter(Boolean));
  return state.tasks.filter(task => task.actual == null).map(task => {
    const assignment = plan.get(task.id);
    const stream = workStream(model, task), fixedStart = task.firstStart == null ? fixed.get(task.id)?.start : undefined;
    const blocked = !!task.wait || (task.deps ?? []).some(id => byId.has(id) && byId.get(id).actual == null);
    const incident = stream === 'troubleshooting' && critical.has((task.priority ?? '').toLowerCase());
    const agreed = dateStatus(task) === 'final', deadline = agreed ? (model.cal.dayIndex(task.asked) + 1) * model.spd : Infinity;
    const missedStart = fixedStart != null && (assignment.late || assignment.unplaced != null || (!task.started && fixedStart < model.now));
    const decision = incident && !task.started ? 'incident' : missedStart ? 'fixed' : agreed && model.missesFinal(task, assignment) ? 'commitment' : '';
    const age = task.created ? Math.max(0, model.cal.dayIndex(model.todayIso) - model.cal.dayIndex(task.created)) : 0;
    return { task, assignment, stream, fixedStart, blocked, decision, deadline, age, importance: impact(task.priority) };
  });
}

const compareReview = (a, b) => Number(b.decision === 'incident') - Number(a.decision === 'incident')
  || (a.fixedStart ?? a.deadline) - (b.fixedStart ?? b.deadline)
  || b.importance - a.importance || b.age - a.age || a.task.rank - b.task.rank;

/** Manager-only proposals. The normal plan preview validates any suggested queue move. */
export function reviewWork(model, state, plan) {
  const entries = assess(model, state, plan);
  return entries.filter(entry => entry.decision).sort(compareReview).map(entry => {
    const { task, assignment, blocked, fixedStart } = entry;
    const canReorder = !task.started && !blocked && fixedStart == null && task.ready <= model.now && Number.isFinite(assignment.start);
    const before = canReorder ? entries.filter(other => other.assignment.who === assignment.who
      && other.task.rank < task.rank && other.assignment.start < assignment.start
      && !other.task.started && other.fixedStart == null && other.deadline === Infinity && !other.decision)
      .sort((a, b) => a.task.rank - b.task.rank)[0] : null;
    return { ...entry, before: before?.task.id };
  });
}

function gapSuggestion(model, state, plan, person, entries) {
  const from = model.now, slots = slotKinds(model, state, plan, person, from, model.spd);
  const first = slots.indexOf('free');
  if (first < 0) return null;
  let end = first;
  while (slots[end] === 'free') end++;
  const start = from + first, length = end - first;
  const candidates = entries.filter(({ task, assignment, stream, blocked, decision, fixedStart, deadline }) =>
    stream === 'troubleshooting' && !task.started && !blocked && !decision && fixedStart == null && deadline === Infinity
    && task.ready <= start && assignment.start >= start + length && model.remaining(task) <= length
    && !(model.production(task) && Math.floor(start / model.spd) % 5 === 4));
  // Two weeks in the queue add one level, up to two levels. Critical incidents are handled separately.
  const priority = entry => entry.importance + Math.min(2, Math.floor(entry.age / 10));
  const best = candidates.sort((a, b) => priority(b) - priority(a) || b.age - a.age || a.task.rank - b.task.rank)[0];
  return best ? { task: best.task, start, length: model.remaining(best.task) } : null;
}

/** Recommendations read the current plan and leave scheduling decisions to its existing actions. */
export function recommendWork(model, state, plan, person) {
  const mine = assess(model, state, plan).filter(entry => entry.assignment.who === person);
  const byStart = (a, b) => a.assignment.start - b.assignment.start || a.task.rank - b.task.rank;
  const scheduled = mine.filter(entry => Number.isFinite(entry.assignment.start)).sort(byStart);
  const viable = entry => !entry.blocked && !entry.assignment.late && entry.assignment.unplaced == null;
  const running = scheduled.find(entry => entry.task.started && viable(entry));
  // The board shows every startable task. The recommendation still follows the first booking.
  const first = scheduled[0];
  const next = running ?? (first && viable(first) && !model.startBlocker(state, plan, first.task) ? first : null);
  const decision = mine.filter(entry => entry.decision && (entry.task !== next?.task || entry.blocked || entry.decision !== 'incident'
    || entry.assignment.start >= model.now + model.spd)).sort(compareReview)[0] ?? null;
  return { next, decision, gap: gapSuggestion(model, state, plan, person, mine) };
}

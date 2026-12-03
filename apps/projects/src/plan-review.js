import { apply } from './scheduler/commands.js';
import { schedule } from './scheduler/schedule.js';

export const proposalsIn = plan => plan.tasks.filter(t => !t.done && !t.excluded && !t.external && t.jira?.teamDate && t.jira.teamDate !== t.jira.due);

export function previewTeamDate(plan, id, options) {
  const task = proposalsIn(plan).find(t => t.id === id);
  if (!task) return { reason: 'This task has no open Team date proposal.' };
  const date = task.jira.teamDate;
  const before = schedule(plan, options);
  if (before.byId.get(id)?.finishDate === date) return { result: before };
  if (task.mode !== 'auto' || before.byId.get(id)?.summary || (task.constraint && task.constraint.type !== 'FNET')) {
    return { reason: 'Adjust the schedule in the Gantt to reach this date. This task has scheduling rules that need your review.' };
  }
  const command = { kind: 'patch', id, patch: { snet: undefined, constraint: { type: 'FNET', date } } };
  // Keep the task's existing earliest start when it has one.
  if (task.snet) return { reason: 'Review the existing earliest start in the Gantt before changing the finish date.' };
  const result = schedule(apply(plan, command).plan, options);
  if (result.byId.get(id)?.finishDate !== date) {
    return { reason: 'The existing dependencies, duration or working calendar prevent this finish. Review the task in the Gantt.' };
  }
  return { command, result };
}

export function dateImpact(plan, result, updates) {
  const byId = new Map(plan.tasks.map(task => [task.id, task]));
  return updates.flatMap(update => {
    const task = byId.get(update.id), row = result.byId.get(update.id);
    if (!task || !row) return [];
    const from = task.jira?.due ?? null, to = update.due ?? null;
    const startChanged = (task.jira?.start ?? null) !== (update.start ?? null);
    if (from === to && !startChanged) return [];
    return [{ id: task.id, name: task.key ?? task.name, from, to, startChanged, milestone: task.milestone,
      breaksAgreement: !!from && task.jira?.teamDate === from && to !== from }];
  });
}

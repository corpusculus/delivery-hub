// Work = Duration × Units, kept consistent the way MS Project does for its three task types.
// Units are percentages per assignment (100 = full time). Work and duration are working minutes.

export const TASK_TYPES = ['fixed-units', 'fixed-work', 'fixed-duration'];
export const ROLES = ['primary', 'backup', 'contributor'];
const units = list => (list ?? []).reduce((s, a) => s + Math.max(0, a.units ?? 0), 0) / 100;

/** Total work of a task: from its assignments (duration × units), else none. */
export const workOf = t => (t.assignments?.length ? Math.round((t.milestone ? 0 : t.duration ?? 0) * units(t.assignments)) : 0);

/**
 * The fields to change on `task` when the user edits `field` to `value` ('duration' | 'work' | 'assignments').
 * Returns a patch { duration?, work?, assignments? }; the caller applies it as one undoable edit.
 */
export function effortPatch(task, field, value) {
  const type = TASK_TYPES.includes(task.taskType) ? task.taskType : 'fixed-units';
  const before = task.assignments ?? [], u = units(before), work = task.work ?? workOf(task), d = task.duration ?? 0;
  const scale = (list, f) => list.map(a => ({ ...a, units: Math.round(a.units * f) }));
  if (field === 'duration') {
    if (!u) return { duration: value };
    // Fixed work keeps the work: units change. Otherwise work follows duration.
    if (type === 'fixed-work' && value > 0) return { duration: value, assignments: scale(before, work / (value * u)) };
    return { duration: value, work: Math.round(value * u) };
  }
  if (field === 'work') {
    if (!u) return { work: value };
    if (type === 'fixed-duration') return { work: value, assignments: d > 0 ? scale(before, value / (d * u)) : before };
    return { work: value, duration: Math.round(value / u) };
  }
  if (field === 'assignments') {
    const nu = units(value);
    if (!nu) return { assignments: value, work: 0 };
    if (!u) return { assignments: value, work: Math.round(d * nu) };
    // Effort-driven: adding or removing people keeps the total work, so the duration changes (or, for fixed duration, everyone's units).
    if (task.effortDriven && value.length !== before.length) {
      if (type === 'fixed-duration') return { assignments: scale(value, work / (d * nu || 1)), work };
      return { assignments: value, work, duration: Math.round(work / nu) };
    }
    // Changed units: fixed units/work keep the work and change the duration; fixed duration changes the work.
    if (type === 'fixed-duration') return { assignments: value, work: Math.round(d * nu) };
    return { assignments: value, work, duration: Math.round(work / nu) };
  }
  throw new Error('Unknown effort field ' + field);
}

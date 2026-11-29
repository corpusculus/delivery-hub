// Recurring tasks: the dates of a recurrence, and the command that adds them as a summary with one child per date.
import { DAY_MS } from './calendar.js';

const MAX = 200;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const msOf = d => (ISO.test(d ?? '') ? Date.parse(d + 'T00:00:00Z') : NaN);
const iso = ms => new Date(ms).toISOString().slice(0, 10);

/**
 * Dates (ISO, sorted) of a recurrence from `start`, at most 200. Needs `count` or `until` (or both: whichever ends first).
 * Weekly uses `weekdays` (0 = Sunday, default the start's weekday); monthly uses `dayOfMonth`, clamped to short months.
 */
export function occurrences({ start, every, interval = 1, weekdays, dayOfMonth, count, until }) {
  const s = msOf(start), end = until == null ? Infinity : msOf(until);
  if (Number.isNaN(s) || Number.isNaN(end)) throw new Error('Enter dates as YYYY-MM-DD.');
  if (!['day', 'week', 'month'].includes(every)) throw new Error('A task recurs every day, week or month.');
  if (!(Number.isInteger(interval) && interval >= 1)) throw new Error('The interval is a whole number of 1 or more.');
  if (count == null && until == null) throw new Error('A recurrence needs a number of occurrences or an end date.');
  if (count != null && !(Number.isInteger(count) && count >= 1)) throw new Error('The number of occurrences is a whole number of 1 or more.');
  const first = new Date(s), days = [...new Set(weekdays ?? [first.getUTCDay()])].sort((a, b) => a - b);
  if (!days.length || !days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error('Weekdays are 0 (Sunday) to 6 (Saturday).');
  const dom = dayOfMonth ?? first.getUTCDate();
  if (!(Number.isInteger(dom) && dom >= 1 && dom <= 31)) throw new Error('The day of the month is 1 to 31.');

  const limit = Math.min(count ?? MAX, MAX), out = [];
  for (let k = 0; out.length < limit; k++) {
    let dates;
    if (every === 'day') dates = [s + k * interval * DAY_MS];
    else if (every === 'week') { const sunday = s - first.getUTCDay() * DAY_MS + k * interval * 7 * DAY_MS; dates = days.map(d => sunday + d * DAY_MS); }
    else {
      const y = first.getUTCFullYear(), m = first.getUTCMonth() + k * interval; // Date.UTC rolls months past 11 into later years
      dates = [Date.UTC(y, m, Math.min(dom, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()))];
    }
    if (dates[0] > end) break;
    for (const t of dates) if (t >= s && t <= end && out.length < limit) out.push(iso(t));
  }
  return out;
}

/** One batch command adding a summary task and one child per date, each starting no earlier than its date. */
export function recurringCommand({ name, duration, dates, parent = null, order }, idPrefix) {
  const sid = idPrefix + ':s';
  return {
    kind: 'batch',
    cmds: [
      { kind: 'add', task: { id: sid, name, parent, order } },
      ...dates.map((date, i) => ({ kind: 'add', task: { id: idPrefix + ':' + i, name: name + ' ' + (i + 1), parent: sid, order: i, duration, constraint: { type: 'SNET', date } } }))
    ]
  };
}

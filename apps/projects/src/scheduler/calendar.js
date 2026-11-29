// Working-time arithmetic. A time is a "working minute": the count of working minutes since the calendar's epoch.
// Adding a duration or lag is plain addition; dates are only converted at the edges.
export const DAY_MS = 86400000;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const msOf = d => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
/** ISO date `n` calendar days after `d`. */
export const isoAdd = (d, n) => iso(msOf(d) + n * DAY_MS);

/** "5", "5d", "4h", "2w", "30m" → working minutes (days and weeks use the calendar's day length). */
export function parseDuration(text, dayMinutes) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(d|day|days|h|hr|hrs|hours?|w|wk|weeks?|m|min|mins?)?\s*$/i.exec(String(text));
  if (!m) return NaN;
  const n = Number(m[1].replace(',', '.')), u = (m[2] ?? 'd').toLowerCase()[0];
  return Math.round(u === 'h' ? n * 60 : u === 'w' ? n * 5 * dayMinutes : u === 'm' ? n : n * dayMinutes);
}

export const DEFAULT_CALENDAR = { week: [0, 480, 480, 480, 480, 480, 0], dayStart: 540, dayMinutes: 480, holidays: [] };

/** `epochIso` is a date on or before every date the plan uses; earlier dates still work (negative minutes). */
export function createCalendar(cal = DEFAULT_CALENDAR, epochIso) {
  const week = cal.week, holidays = new Set(cal.holidays ?? []);
  if (!week.some(m => m > 0)) throw new Error('The calendar needs at least one working day.');
  const epoch = msOf(epochIso);
  const minutesOn = day => { const ms = epoch + day * DAY_MS; return holidays.has(iso(ms)) ? 0 : week[new Date(ms).getUTCDay()]; };
  // cum[i] = working minutes before day (lo + i); grown in both directions on demand.
  let lo = 0, cum = [0];
  const grow = day => {
    while (day >= lo + cum.length - 1) { const d = lo + cum.length - 1; cum.push(cum.at(-1) + minutesOn(d)); }
    while (day < lo) { lo--; const m = minutesOn(lo); cum = cum.map(c => c + m); cum.unshift(0); }
  };
  const before = day => { grow(day); return cum[day - lo] - cum[-lo]; }; // relative to epoch day 0
  const dayOf = d => Math.round((msOf(d) - epoch) / DAY_MS);

  /** Working minute at the start of a date (a non-working date maps to the start of the next working day). */
  const toWork = d => before(dayOf(d));
  /** Working minute at the end of a date (a non-working date maps to the end of the previous working day). */
  const toWorkEnd = d => before(dayOf(d) + 1);
  /** The day index holding working minute w; `end` puts a minute at a day boundary into the earlier day. */
  function dayAt(w, end) {
    const target = end ? w - 1 : w;
    let a = -1, b = 1; // find days a < b with before(a) <= target < before(b)
    while (before(a) > target) a *= 2;
    while (before(b) <= target) b *= 2;
    while (b - a > 1) { const m = Math.floor((a + b) / 2); before(m) <= target ? (a = m) : (b = m); }
    return a;
  }
  const dateOf = w => iso(epoch + dayAt(w, false) * DAY_MS);
  /** Date a finish at working minute w falls on (a task ending at 17:00 finishes that day, not the next). */
  const finishDateOf = w => iso(epoch + dayAt(w, true) * DAY_MS);
  /** Wall-clock { date, minute of day } of a working minute; `end` keeps a day-boundary finish on its own day. */
  function timeOf(w, end = false) {
    const day = dayAt(w, end);
    return { date: iso(epoch + day * DAY_MS), minute: cal.dayStart + (w - before(day)) };
  }
  /** Working minute of a wall-clock time (minutes outside the working day are clamped to it). */
  const fromTime = (d, minute) => { const day = dayOf(d), len = before(day + 1) - before(day); return before(day) + Math.max(0, Math.min(len, minute - cal.dayStart)); };
  const isWorking = d => minutesOn(dayOf(d)) > 0;
  /**
   * End of `d` working minutes of work starting at w, skipping `blocked` dates (e.g. days every assigned resource is absent).
   * Without blocked dates this is w + d.
   */
  function advance(w, d, blocked) {
    if (!blocked?.size) return w + d;
    let day = dayAt(w, false);
    for (let guard = 0; guard < 20000; guard++, day++) {
      const from = Math.max(w, before(day)), to = before(day + 1);
      if (to <= from || blocked.has(iso(epoch + day * DAY_MS))) continue;
      if (d <= to - from) return from + d;
      d -= to - from;
    }
    throw new Error('Blocked dates leave no working time.');
  }
  /** Start of `d` working minutes of work that must end at w, skipping `blocked` dates. */
  function retreat(w, d, blocked) {
    if (!blocked?.size) return w - d;
    let day = dayAt(w, true);
    for (let guard = 0; guard < 20000; guard++, day--) {
      const from = before(day), to = Math.min(w, before(day + 1));
      if (to <= from || blocked.has(iso(epoch + day * DAY_MS))) continue;
      if (d <= to - from) return to - d;
      d -= to - from;
    }
    throw new Error('Blocked dates leave no working time.');
  }
  /** Working minutes on each date from `from` to `to` (inclusive): [[iso, minutes], …]. */
  function days(fromIso, toIso) {
    const out = [];
    for (let day = dayOf(fromIso), end = dayOf(toIso); day <= end; day++) out.push([iso(epoch + day * DAY_MS), before(day + 1) - before(day)]);
    return out;
  }
  /** First working minute of a date and the minute after its last. */
  const bounds = d => [before(dayOf(d)), before(dayOf(d) + 1)];
  return { toWork, toWorkEnd, dateOf, finishDateOf, timeOf, fromTime, isWorking, advance, retreat, days, bounds, dayMinutes: cal.dayMinutes };
}

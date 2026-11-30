import { DEFAULT_CFG, formatDuration, parseDuration } from './duration.js';

// Totals are recomputed from all stored worklogs on every save (never incremented), so a lost update self-heals.
export function sumWorklogs(worklogs) {
  return worklogs.reduce(
    (t, w) => ({
      timeSpentSeconds: t.timeSpentSeconds + w.timeSpentSeconds,
      chargedSeconds: t.chargedSeconds + w.chargedSeconds,
    }),
    { timeSpentSeconds: 0, chargedSeconds: 0 },
  );
}

/** Remaining follows worked time only. No estimate yet (undefined) stays undefined. */
export function nextRemaining(current, deltaSpentSeconds, explicitRemaining) {
  if (explicitRemaining != null) return explicitRemaining;
  if (current == null) return undefined;
  return Math.max(0, current - deltaSpentSeconds);
}

const KEYS = ['originalEstimateSeconds', 'timeSpentSeconds', 'remainingEstimateSeconds', 'chargedSeconds'];

/** The object stored in the Jira field: numbers (the JSON schema allows no nulls) plus a text summary for list views. */
export function buildFieldValue(totals, cfg = DEFAULT_CFG) {
  const value = Object.fromEntries(KEYS.filter((k) => totals[k] != null).map((k) => [k, totals[k]]));
  const f = (s) => formatDuration(s, cfg);
  value.text = [
    value.originalEstimateSeconds != null && `est ${f(value.originalEstimateSeconds)}`,
    `spent ${f(value.timeSpentSeconds ?? 0)}`,
    value.remainingEstimateSeconds != null && `rem ${f(value.remainingEstimateSeconds)}`,
    `charged ${f(value.chargedSeconds ?? 0)}`,
  ].filter(Boolean).join(' · ');
  return value;
}

/** perms: { PERMISSION_KEY: boolean } from /mypermissions. action: 'edit' | 'delete'. */
export function canChangeWorklog(perms, isAuthor, action) {
  const a = action.toUpperCase();
  return Boolean(perms[`${a}_ALL_WORKLOGS`] || (isAuthor && perms[`${a}_OWN_WORKLOGS`]));
}

const cell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheets from running it as a formula (OWASP CSV injection list)
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hours = (s) => (s / 3600).toFixed(2).replace('.', ',');
const minutes = (s) => Math.round(s / 60);

/** UTF-8 BOM + semicolons + comma decimals: opens correctly in Excel with European locales. */
// Hours are rounded per row, so their sum can drift from the report (6 x 10m = 6 x 0,17 = 1,02 h). The whole-minute
// columns sum exactly; they come last so files read by column position keep working.
export function worklogsToCsv(rows) {
  const header = ['Issue Key', 'Field', 'User', 'Account ID', 'Date', 'Worked (h)', 'Charged (h)', 'Comment', 'Worked (min)', 'Charged (min)'];
  const lines = rows.map((r) =>
    [r.issueKey, r.fieldName, r.userName, r.accountId, r.started, hours(r.timeSpentSeconds), hours(r.chargedSeconds), r.comment,
      minutes(r.timeSpentSeconds), minutes(r.chargedSeconds)]
      .map(cell)
      .join(';'),
  );
  return '﻿' + [header.join(';'), ...lines].join('\r\n');
}

const blank = (s) => String(s ?? '').trim() === '';

/** Turns the log-work form's text inputs into the resolver payload, or { error } for the user. Charged defaults to time spent. */
export function parseWorklogForm({ timeSpent, charged, started, comment, remaining }, cfg = DEFAULT_CFG) {
  const timeSpentSeconds = parseDuration(timeSpent, cfg);
  if (!timeSpentSeconds) return { error: 'Time spent: enter a duration like 2h or 1d 3h 30m.' };
  const chargedSeconds = blank(charged) ? timeSpentSeconds : parseDuration(charged, cfg);
  if (chargedSeconds == null) return { error: 'Charged: enter a duration like 2h, or 0 if not billable.' };
  const remainingEstimateSeconds = blank(remaining) ? undefined : parseDuration(remaining, cfg);
  if (remainingEstimateSeconds === null) return { error: 'Remaining: enter a duration like 4h, or leave it empty.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(started ?? '')) return { error: 'Date: pick the day the work was done.' };
  return { payload: { timeSpentSeconds, chargedSeconds, started, comment: comment ?? '', remainingEstimateSeconds } };
}

/** Groups worklogs by keyOf(w) into { key, first, count, timeSpentSeconds, chargedSeconds }, biggest charged first. */
export function totalsBy(worklogs, keyOf) {
  const groups = new Map();
  for (const w of worklogs) {
    const key = keyOf(w);
    const g = groups.get(key) ?? { key, first: w, count: 0, timeSpentSeconds: 0, chargedSeconds: 0 };
    g.count += 1;
    g.timeSpentSeconds += w.timeSpentSeconds;
    g.chargedSeconds += w.chargedSeconds;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.chargedSeconds - a.chargedSeconds || b.timeSpentSeconds - a.timeSpentSeconds);
}

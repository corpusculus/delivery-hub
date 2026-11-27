import { DEFAULT_CFG, formatDuration } from './duration.js';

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
  if (/^[=+\-@]/.test(s)) s = `'${s}`; // stop spreadsheets from running it as a formula
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hours = (s) => (s / 3600).toFixed(2).replace('.', ',');

/** UTF-8 BOM + semicolons + comma decimals: opens correctly in Excel with European locales. */
export function worklogsToCsv(rows) {
  const header = ['Issue Key', 'Field', 'User', 'Account ID', 'Date', 'Worked (h)', 'Charged (h)', 'Comment'];
  const lines = rows.map((r) =>
    [r.issueKey, r.fieldName, r.userName, r.accountId, r.started, hours(r.timeSpentSeconds), hours(r.chargedSeconds), r.comment]
      .map(cell)
      .join(';'),
  );
  return '﻿' + [header.join(';'), ...lines].join('\r\n');
}

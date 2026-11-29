// Jira-style durations: "2w 1d 3h 30m", decimals allowed ("1.5h"), a plain number means minutes.
// copyToJira: which time each worklog copies into Jira's own work log (read by the SAP export in Delivery Hub Teams).
export const DEFAULT_CFG = { hoursPerDay: 8, daysPerWeek: 5, copyToJira: 'worked' };

const unitSeconds = ({ hoursPerDay, daysPerWeek }) => ({
  w: daysPerWeek * hoursPerDay * 3600,
  d: hoursPerDay * 3600,
  h: 3600,
  m: 60,
});

/** Seconds (rounded to whole minutes), or null when the text is empty or not a duration. */
export function parseDuration(text, cfg = DEFAULT_CFG) {
  const s = String(text ?? '').trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s)) * 60;
  if (!/^(\d+(\.\d+)?\s*[wdhm]\s*)+$/.test(s)) return null;
  const units = unitSeconds(cfg);
  let total = 0;
  for (const [, num, unit] of s.matchAll(/(\d+(?:\.\d+)?)\s*([wdhm])/g)) total += Number(num) * units[unit];
  return Math.round(total / 60) * 60;
}

export function formatDuration(seconds, cfg = DEFAULT_CFG) {
  const units = unitSeconds(cfg);
  let rest = Math.round((seconds || 0) / 60) * 60;
  const parts = [];
  for (const unit of ['w', 'd', 'h', 'm']) {
    const n = Math.floor(rest / units[unit]);
    if (n > 0) {
      parts.push(`${n}${unit}`);
      rest -= n * units[unit];
    }
  }
  return parts.join(' ') || '0m';
}

/** Hours and minutes only ("31h 17m"): for totals that mix fields with different hours per day. */
export function formatHours(seconds) {
  const minutes = Math.round((seconds || 0) / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ') || '0h';
}

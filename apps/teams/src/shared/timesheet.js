// SAP timesheet export: half-month periods, cost center rules and one timesheet per person.
// Pure functions, used by the backend (src/service.js) and the SAP export page (static/sap).
import { UserError, LEAVE_REASONS } from './model.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
const isoPlus = (iso, days) => new Date(Date.parse(iso + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
const lastOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // m is 1-based

/** A period: 'YYYY-MM-A' (1st to 20th) or 'YYYY-MM-B' (21st to the last day of the month). */
export function period(key) {
  const m = /^(\d{4})-(\d{2})-([AB])$/.exec(String(key ?? ''));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new UserError('Choose a valid period.');
  const ym = m[1] + '-' + m[2];
  return m[3] === 'A' ? { key, from: ym + '-01', to: ym + '-20' } : { key, from: ym + '-21', to: lastOfMonth(Number(m[1]), Number(m[2])) };
}
/** The period a date falls in. */
export const periodOf = iso => period(iso.slice(0, 7) + (Number(iso.slice(8)) <= 20 ? '-A' : '-B'));
/** The period to export by default: the one ending today (export day), else the latest one that has ended. */
export function defaultPeriod(today) {
  const p = periodOf(today);
  return p.to === today ? p : periodOf(isoPlus(p.from, -1));
}
/** The period before or after. */
export const shiftPeriod = (key, dir) => { const p = period(key); return dir < 0 ? periodOf(isoPlus(p.from, -1)) : periodOf(isoPlus(p.to, 1)); };
/** Every date of a period. */
export function periodDays({ from, to }) {
  const out = [];
  for (let d = from; d <= to; d = isoPlus(d, 1)) out.push(d);
  return out;
}

/** The SAP export settings as saved: { rules, exportGroup }. Throws UserError on bad input. */
export function validateSap(input) {
  const fail = msg => { throw new UserError(msg); };
  const rules = Array.isArray(input?.rules) ? input.rules : [];
  if (rules.length > 100) fail('At most 100 cost center rules are supported.'); // all rules share one 240 KB storage key
  const out = rules.map((r, i) => {
    const label = 'Rule ' + (i + 1);
    const name = String(r?.name ?? '').trim(), costCenter = String(r?.costCenter ?? '').trim(), jql = String(r?.jql ?? '').trim();
    const from = String(r?.from ?? '').trim(), to = String(r?.to ?? '').trim();
    if (!name || name.length > 80) fail(label + ': enter a name of up to 80 characters.');
    // Goes into a spreadsheet cell; letters, digits and simple separators only, so it is never read as a formula.
    if (costCenter.length > 20 || !/^[\w./ -]*$/.test(costCenter)) fail(name + ': the cost center may hold up to 20 letters, digits, spaces and . / - _');
    const project = String(r?.project ?? '').trim();
    const types = [...new Set((Array.isArray(r?.types) ? r.types : []).map(t => String(t).trim()).filter(Boolean))];
    if (project && !/^[A-Z][A-Z0-9_]{0,19}$/.test(project)) fail(name + ': choose a Jira project.');
    if (types.length > 30 || types.some(t => t.length > 60)) fail(name + ': choose at most 30 work types.');
    if (!project && !types.length && !jql) fail(name + ': choose a project, or enter a Jira search (JQL).');
    if (jql.length > 1000) fail(name + ': the Jira search (JQL) may hold up to 1000 characters.');
    if (/\border\s+by\b/i.test(jql)) fail(name + ': leave ORDER BY out of the search; it is combined with other conditions.');
    if ((from && !ISO.test(from)) || (to && !ISO.test(to))) fail(name + ': dates must be YYYY-MM-DD.');
    if (from && to && to < from) fail(name + ': "valid to" is before "valid from".');
    return { name, costCenter, from, to, project, types, jql };
  });
  const exportGroup = String(input?.exportGroup ?? '').trim();
  if (exportGroup.length > 255) fail('The export group name is too long.');
  return { rules: out, exportGroup };
}

/** The Jira search a rule stands for: its project, work types and extra JQL, all of which must match. */
export function ruleJql(r) {
  const quote = v => '"' + String(v).replace(/["\\]/g, '\\$&') + '"';
  return [r.project && 'project = ' + quote(r.project), r.types?.length && 'issuetype in (' + r.types.map(quote).join(', ') + ')', r.jql && '(' + r.jql + ')'].filter(Boolean).join(' AND ');
}

const hours = minutes => Math.round(minutes / 60 * 100) / 100;
const weekdayIndex = iso => (new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7; // Monday 0 … Sunday 6

/**
 * One timesheet per person for a period.
 * - logs: [{ accountId, issueKey, date, minutes, reason }]; `reason` is set (a leave reason, or '' for none) on time-off issues.
 * - matches: { issueKey: [rule indexes whose JQL finds the issue] }.
 * - people: [{ accountId, name, hoursPerDay, days (0 = Monday … 4 = Friday), holidays: [iso], inTeam, hideReason }].
 * Returns { sheets, problems }. Every logged minute lands on some row, so a sheet's total is always what was logged.
 */
export function buildTimesheets({ logs, rules, matches, people, period: p }) {
  const days = periodDays(p), col = new Map(days.map((d, i) => [d, i]));
  const byId = new Map(people.map(x => [x.accountId, x]));
  const sheets = new Map(), problems = [], unmatched = new Set();
  const sheetOf = person => sheets.get(person.accountId) ?? sheets.set(person.accountId, { person, rows: new Map() }).get(person.accountId);
  const ruleFor = (key, date) => (matches[key] ?? []).filter(i => rules[i] && (!rules[i].from || rules[i].from <= date) && (!rules[i].to || date <= rules[i].to)).sort((a, b) => a - b)[0];

  for (const log of logs) {
    const person = byId.get(log.accountId), i = col.get(log.date);
    if (!person || i === undefined || !(log.minutes > 0)) continue;
    let id, label, costCenter = '', order;
    if (log.reason != null) {
      label = person.hideReason || !log.reason ? 'Time off' : log.reason;
      id = 'off:' + label; order = 2000 + Math.max(0, LEAVE_REASONS.indexOf(label));
    } else {
      const r = ruleFor(log.issueKey, log.date);
      if (r === undefined) {
        id = 'unassigned'; label = 'Unassigned'; order = 1000;
        if (!unmatched.has(person.accountId + ' ' + log.issueKey)) {
          unmatched.add(person.accountId + ' ' + log.issueKey);
          problems.push({ kind: 'unmatched', accountId: person.accountId, name: person.name, issueKey: log.issueKey, date: log.date, text: log.issueKey + ' matches no cost center rule on ' + log.date + '.' });
        }
      } else {
        // Rules with the same name and number make one row (a rule split in two by dates, say).
        ({ name: label, costCenter } = rules[r]); id = 'cc:' + costCenter + '|' + label; order = r; // a cost center never holds '|'
      }
    }
    const rows = sheetOf(person).rows;
    const row = rows.get(id) ?? rows.set(id, { id, label, costCenter, order, minutes: days.map(() => 0) }).get(id);
    if (order < row.order) row.order = order;
    row.minutes[i] += log.minutes;
  }

  for (const person of people) {
    const sheet = sheetOf(person), holidays = new Set(person.holidays ?? []);
    const expected = days.map(d => (holidays.has(d) || !(person.days ?? [0, 1, 2, 3, 4]).includes(weekdayIndex(d)) ? 0 : Math.round(person.hoursPerDay * 60)));
    const rows = [...sheet.rows.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
    const logged = days.map((_, i) => rows.reduce((s, r) => s + r.minutes[i], 0));
    days.forEach((d, i) => {
      if (logged[i] !== expected[i]) problems.push({ kind: 'mismatch', accountId: person.accountId, name: person.name, date: d, text: d + ': ' + hours(logged[i]) + ' h logged, ' + hours(expected[i]) + ' h expected.' });
    });
    if (!person.inTeam) problems.push({ kind: 'noTeam', accountId: person.accountId, name: person.name, text: 'Not in any team: ' + person.hoursPerDay + ' h a day, Monday to Friday, assumed.' });
    Object.assign(sheet, {
      accountId: person.accountId, name: person.name, days,
      rows: rows.map(r => ({ id: r.id, label: r.label, costCenter: r.costCenter, hours: r.minutes.map(hours), total: hours(r.minutes.reduce((s, m) => s + m, 0)) })),
      totals: logged.map(hours), expected: expected.map(hours), total: hours(logged.reduce((s, m) => s + m, 0))
    });
    delete sheet.person;
  }
  const rank = { unmatched: 0, mismatch: 1, noTeam: 2 };
  problems.sort((a, b) => a.name.localeCompare(b.name) || rank[a.kind] - rank[b.kind] || String(a.date ?? '').localeCompare(String(b.date ?? '')));
  return { sheets: [...sheets.values()].sort((a, b) => a.name.localeCompare(b.name)), problems };
}

/** What was sent to SAP, kept to spot later changes: { accountId: { rowId: hours[] } }. */
export const snapshotOf = sheets => Object.fromEntries(sheets.map(s => [s.accountId, Object.fromEntries(s.rows.map(r => [r.id, r.hours]))]));

/** Cells that differ from what was exported: [{ accountId, name, row, date, was, now }]. Only people in `sheets` are compared. */
export function changesSince(snapshot, sheets) {
  const out = [];
  for (const s of sheets) {
    const was = snapshot[s.accountId] ?? {}, now = Object.fromEntries(s.rows.map(r => [r.id, r]));
    for (const id of new Set([...Object.keys(was), ...Object.keys(now)])) {
      const label = now[id]?.label ?? (id.startsWith('cc:') ? id.slice(id.indexOf('|') + 1) : id === 'unassigned' ? 'Unassigned' : id.replace(/^off:/, ''));
      s.days.forEach((d, i) => {
        const a = was[id]?.[i] ?? 0, b = now[id]?.hours[i] ?? 0;
        if (a !== b) out.push({ accountId: s.accountId, name: s.name, row: label, date: d, was: a, now: b });
      });
    }
  }
  return out;
}

/** A person's sheet as spreadsheet rows (strings and numbers; empty cells are ''). */
export function sheetRows(sheet, p) {
  const blank = v => (v ? v : '');
  return [
    [sheet.name, '', 'Period', p.from + ' – ' + p.to],
    [],
    ['Activity', 'Cost center', ...sheet.days.map(d => Number(d.slice(8))), 'Total'],
    ...sheet.rows.map(r => [r.label, r.costCenter, ...r.hours.map(blank), r.total]),
    ['Total', '', ...sheet.totals.map(blank), sheet.total],
    ['Expected', '', ...sheet.expected.map(blank), Math.round(sheet.expected.reduce((s, h) => s + h, 0) * 100) / 100]
  ];
}

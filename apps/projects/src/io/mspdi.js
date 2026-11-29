// Microsoft Project XML (MSPDI) import and export. Runs in the browser (DOMParser); tests use jsdom.
// Import returns a neutral "outline" ({ tasks with ref/level, links by ref }) that io/outline.js turns into plan commands.
import { outline, LINK_TYPES } from '../scheduler/schedule.js';
import { DAY_MS } from '../scheduler/calendar.js';

const MS_LINK = { 0: 'FF', 1: 'FS', 2: 'SF', 3: 'SS' }, TO_MS = { FF: 0, FS: 1, SF: 2, SS: 3 };
const ELAPSED = new Set([4, 6, 8, 10, 12, 20]);
const CONSTRAINTS = ['As soon as possible', 'As late as possible', 'Must start on', 'Must finish on', 'Start no earlier than', 'Start no later than', 'Finish no earlier than', 'Finish no later than'];

/** ISO 8601 duration as used by MS Project ("PT40H0M0S", "P2DT4H0M0S") → minutes; days count as `dayMinutes`. */
export function durationMinutes(text, dayMinutes = 480) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(text ?? '').trim());
  if (!m) return 0;
  const [, d = 0, h = 0, min = 0, s = 0] = m.map(Number.parseFloat).map(v => v || 0);
  return Math.round(d * dayMinutes + h * 60 + min + s / 60);
}
const pt = minutes => 'PT' + Math.floor(minutes / 60) + 'H' + (minutes % 60) + 'M0S';

export function parseMspdi(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length || doc.documentElement.localName !== 'Project') throw new Error('This is not a Microsoft Project XML file. In Project, use File → Save As → XML.');
  const kids = (el, name) => [...(el?.children ?? [])].filter(c => c.localName === name);
  const kid = (el, name) => kids(el, name)[0];
  const text = (el, name) => kid(el, name)?.textContent?.trim() ?? '';
  const root = doc.documentElement, skipped = new Map(), skip = what => skipped.set(what, (skipped.get(what) ?? 0) + 1);
  const dayMinutes = Number(text(root, 'MinutesPerDay')) || 480;

  // ---- calendar: the project's base calendar, weekday hours and non-working exceptions ----
  let calendar = null;
  const cal = kids(kid(root, 'Calendars'), 'Calendar').find(c => text(c, 'UID') === text(root, 'CalendarUID'));
  if (cal) {
    const week = [0, 0, 0, 0, 0, 0, 0], holidays = [];
    let dayStart = 24 * 60;
    const minutesOf = t => { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); };
    const span = wd => kids(kid(wd, 'WorkingTimes'), 'WorkingTime').reduce((sum, w) => {
      const from = minutesOf(text(w, 'FromTime')), to = minutesOf(text(w, 'ToTime')) || 1440;
      dayStart = Math.min(dayStart, from);
      return sum + Math.max(0, to - from);
    }, 0);
    const addRange = (from, to) => {
      for (let d = Date.parse(from.slice(0, 10) + 'T00:00:00Z'), end = Date.parse(to.slice(0, 10) + 'T00:00:00Z'), n = 0; d <= end && n < 366; d += DAY_MS, n++) holidays.push(new Date(d).toISOString().slice(0, 10));
    };
    for (const wd of kids(kid(cal, 'WeekDays'), 'WeekDay')) {
      const type = Number(text(wd, 'DayType')), working = text(wd, 'DayWorking') === '1';
      if (type >= 1 && type <= 7) week[type - 1] = working ? span(wd) : 0;
      else if (type === 0 && !working) { const tp = kid(wd, 'TimePeriod'); if (tp) addRange(text(tp, 'FromDate'), text(tp, 'ToDate')); } // MS Project 2003 exceptions
    }
    for (const ex of kids(kid(cal, 'Exceptions'), 'Exception')) {
      const tp = kid(ex, 'TimePeriod');
      if (text(ex, 'DayWorking') !== '1' && tp) addRange(text(tp, 'FromDate'), text(tp, 'ToDate'));
      else skip('working-time exceptions (extra working days)');
    }
    if (week.some(m => m > 0)) calendar = { week, dayStart: dayStart < 1440 ? dayStart : 480, dayMinutes, holidays: [...new Set(holidays)].sort() };
  }

  // ---- tasks ----
  const tasks = [], links = [];
  for (const t of kids(kid(root, 'Tasks'), 'Task')) {
    const level = Number(text(t, 'OutlineLevel')), uid = text(t, 'UID');
    if (!uid || level === 0 || text(t, 'IsNull') === '1') continue; // project summary row, blank rows
    const ctype = Number(text(t, 'ConstraintType') || 0), cdate = text(t, 'ConstraintDate').slice(0, 10) || undefined;
    const task = {
      ref: uid, level: Math.max(1, level), name: text(t, 'Name') || 'Task ' + uid,
      duration: durationMinutes(text(t, 'Duration'), dayMinutes), milestone: text(t, 'Milestone') === '1',
      mode: text(t, 'Manual') === '1' ? 'manual' : 'auto', start: text(t, 'Start').slice(0, 10) || undefined,
      deadline: text(t, 'Deadline').slice(0, 10) || undefined, progress: Math.max(0, Math.min(100, Number(text(t, 'PercentComplete')) || 0))
    };
    if (ctype === 4 || ctype === 2) { task.snet = cdate; if (ctype === 2) skip('"Must start on" constraints (imported as start no earlier than)'); }
    else if (ctype) skip('"' + CONSTRAINTS[ctype] + '" constraints');
    if (kids(t, 'Baseline').length) skip('task baselines (save a new baseline after importing)');
    tasks.push(task);
    for (const p of kids(t, 'PredecessorLink')) {
      const fmt = Number(text(p, 'LagFormat'));
      if (fmt === 19 || fmt === 20) { skip('percentage lags (imported without lag)'); }
      else if (ELAPSED.has(fmt)) skip('elapsed lags (imported as working time)');
      links.push({ from: text(p, 'PredecessorUID'), to: uid, type: MS_LINK[Number(text(p, 'Type') || 1)] ?? 'FS', lag: fmt === 19 || fmt === 20 ? 0 : Math.round(Number(text(p, 'LinkLag') || 0) / 10) });
    }
  }
  if (kids(kid(root, 'Resources'), 'Resource').length) skip('resources and assignments (not planned yet)');
  const refs = new Set(tasks.map(t => t.ref));
  return {
    name: text(root, 'Title') || text(root, 'Name'), projectStart: text(root, 'StartDate').slice(0, 10) || undefined, calendar, tasks,
    links: links.filter(l => refs.has(l.from) && l.from !== l.to),
    skipped: [...skipped].map(([what, n]) => n + ' × ' + what)
  };
}

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const tag = (name, v) => (v === undefined || v === null || v === '' ? '' : '<' + name + '>' + esc(v) + '</' + name + '>');

/** MSPDI document for a scheduled plan. `name` is the project title. */
export function toMspdi(plan, result, name = 'Project plan') {
  const { cal } = result, rows = outline(plan.tasks.filter(t => !t.excluded && !t.external)), uid = new Map(rows.map((r, i) => [r.task.id, i + 1]));
  const hm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0') + ':00';
  const at = (w, end) => { const t = cal.timeOf(w, end); return t.date + 'T' + hm(Math.min(t.minute, 1439)); };
  const c = plan.calendar;
  const weekDays = c.week.map((m, i) => '<WeekDay><DayType>' + (i + 1) + '</DayType><DayWorking>' + (m ? 1 : 0) + '</DayWorking>' +
    (m ? '<WorkingTimes><WorkingTime><FromTime>' + hm(c.dayStart) + '</FromTime><ToTime>' + hm(Math.min(c.dayStart + m, 1439)) + '</ToTime></WorkingTime></WorkingTimes>' : '') + '</WeekDay>').join('');
  const exceptions = c.holidays.map(d => '<Exception><TimePeriod><FromDate>' + d + 'T00:00:00</FromDate><ToDate>' + d + 'T23:59:00</ToDate></TimePeriod><Occurrences>1</Occurrences><Name>Holiday</Name><Type>1</Type><DayWorking>0</DayWorking></Exception>').join('');
  const tasks = rows.map((r, i) => {
    const t = r.task, s = result.byId.get(t.id);
    if (!s) return '';
    const preds = plan.links.filter(l => l.to === t.id && uid.has(l.from)).map(l => '<PredecessorLink><PredecessorUID>' + uid.get(l.from) + '</PredecessorUID><Type>' + TO_MS[LINK_TYPES.includes(l.type) ? l.type : 'FS'] + '</Type><LinkLag>' + l.lag * 10 + '</LinkLag><LagFormat>7</LagFormat></PredecessorLink>').join('');
    return '<Task>' + tag('UID', i + 1) + tag('ID', i + 1) + tag('Name', t.name) + tag('WBS', r.wbs) + tag('OutlineNumber', r.wbs) + tag('OutlineLevel', r.depth + 1) +
      tag('Start', at(s.start, false)) + tag('Finish', at(s.finish, s.finish > s.start)) + tag('Duration', pt(s.finish - s.start)) + '<DurationFormat>7</DurationFormat>' +
      tag('Milestone', t.milestone ? 1 : 0) + tag('Summary', r.summary ? 1 : 0) + tag('Manual', t.mode === 'manual' ? 1 : 0) +
      tag('PercentComplete', t.done ? 100 : t.progress ?? 0) + (t.snet && t.mode !== 'manual' ? tag('ConstraintType', 4) + tag('ConstraintDate', t.snet + 'T00:00:00') : tag('ConstraintType', 0)) +
      (t.deadline ? tag('Deadline', t.deadline + 'T' + hm(Math.min(c.dayStart + c.dayMinutes, 1439))) : '') + (t.key ? tag('Hyperlink', t.key) : '') + preds + '</Task>';
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Project xmlns="http://schemas.microsoft.com/project">' + tag('Name', name) + tag('Title', name) +
    tag('StartDate', plan.projectStart + 'T' + hm(c.dayStart)) + tag('MinutesPerDay', c.dayMinutes) + tag('MinutesPerWeek', c.week.reduce((a, b) => a + b, 0)) + '<CalendarUID>1</CalendarUID>' +
    '<Calendars><Calendar><UID>1</UID><Name>Standard</Name><IsBaseCalendar>1</IsBaseCalendar><WeekDays>' + weekDays + '</WeekDays><Exceptions>' + exceptions + '</Exceptions></Calendar></Calendars>' +
    '<Tasks>' + tasks + '</Tasks></Project>\n';
}

// Microsoft Project XML (MSPDI) import and export. Runs in the browser (DOMParser); tests use jsdom.
// Import returns a neutral "outline" ({ tasks with ref/level, links by ref }) that io/outline.js turns into plan commands.
import { outline, LINK_TYPES } from '../scheduler/schedule.js';
import { DAY_MS } from '../scheduler/calendar.js';
import { workOf } from '../scheduler/effort.js';

const MS_LINK = { 0: 'FF', 1: 'FS', 2: 'SF', 3: 'SS' }, TO_MS = { FF: 0, FS: 1, SF: 2, SS: 3 };
const ELAPSED = new Set([4, 6, 8, 10, 12, 20]);
// MS Project constraint codes 0-7 in the plan's names, and its task types 0-2.
const CONSTRAINT_CODES = ['ASAP', 'ALAP', 'MSO', 'MFO', 'SNET', 'SNLT', 'FNET', 'FNLT'], TASK_TYPE = { 0: 'fixed-units', 1: 'fixed-duration', 2: 'fixed-work' };
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const CONSTRAINTS = ['As soon as possible', 'As late as possible', 'Must start on', 'Must finish on', 'Start no earlier than', 'Start no later than', 'Finish no earlier than', 'Finish no later than'];

/** ISO 8601 duration as used by MS Project ("PT40H0M0S", "P2DT4H0M0S") → minutes; days count as `dayMinutes`. */
export function durationMinutes(text, dayMinutes = 480) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(text ?? '').trim());
  if (!m) return 0;
  const [, d = 0, h = 0, min = 0, s = 0] = m.map(Number.parseFloat).map(v => v || 0);
  return Math.round(d * dayMinutes + h * 60 + min + s / 60);
}
const pt = minutes => 'PT' + Math.floor(minutes / 60) + 'H' + (minutes % 60) + 'M0S';

/**
 * People become placeholders `file:<name>` (the planner maps them to the Jira project's people before importing); `people` lists their names.
 * What the plan has no field for (notes, custom fields, actuals, cost, everyone on the task) goes into each task's `description`.
 */
export function parseMspdi(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length || doc.documentElement.localName !== 'Project') throw new Error('This is not a Microsoft Project XML file. In Project, use File → Save As → XML.');
  const kids = (el, name) => [...(el?.children ?? [])].filter(c => c.localName === name);
  const kid = (el, name) => kids(el, name)[0];
  const text = (el, name) => kid(el, name)?.textContent?.trim() ?? '';
  const root = doc.documentElement, skipped = new Map(), skip = what => skipped.set(what, (skipped.get(what) ?? 0) + 1);
  skip.n = (n, what) => skipped.set(what, (skipped.get(what) ?? 0) + n);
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
      else skip('extra working days (calendar exceptions): the calendar has a working week and holidays only');
    }
    if (week.some(m => m > 0)) calendar = { week, dayStart: dayStart < 1440 ? dayStart : 480, dayMinutes, holidays: [...new Set(holidays)].sort() };
  }

  // ---- tasks ----
  const tasks = [], links = [], baseline = [], money = v => Math.round(Number(v || 0)) / 100; // MSPDI keeps currency in hundredths
  // Custom fields by FieldID: the name the project gave them (Alias), else Project's own (Text1...).
  const fieldName = new Map(kids(kid(root, 'ExtendedAttributes'), 'ExtendedAttribute').map(x => [text(x, 'FieldID'), text(x, 'Alias') || text(x, 'FieldName')]));
  const details = new Map(), amount = v => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), hours = m => Math.round(m / 6) / 10 + ' h';
  for (const t of kids(kid(root, 'Tasks'), 'Task')) {
    const level = Number(text(t, 'OutlineLevel')), uid = text(t, 'UID');
    if (!uid || level === 0 || text(t, 'IsNull') === '1') continue; // project summary row, blank rows
    const ctype = Number(text(t, 'ConstraintType') || 0), cdate = text(t, 'ConstraintDate').slice(0, 10) || undefined;
    const task = {
      ref: uid, level: Math.max(1, level), name: text(t, 'Name') || 'Task ' + uid,
      duration: durationMinutes(text(t, 'Duration'), dayMinutes), milestone: text(t, 'Milestone') === '1',
      mode: text(t, 'Manual') === '1' ? 'manual' : 'auto', start: text(t, 'Start').slice(0, 10) || undefined,
      deadline: text(t, 'Deadline').slice(0, 10) || undefined, progress: Math.max(0, Math.min(100, Number(text(t, 'PercentComplete')) || 0)),
      taskType: TASK_TYPE[text(t, 'Type')] ?? 'fixed-units', effortDriven: text(t, 'EffortDriven') === '1'
    };
    if (JIRA_KEY.test(text(t, 'Hyperlink'))) task.key = text(t, 'Hyperlink'); // the export writes each task's Jira key here
    if (ctype === 4) task.snet = cdate;
    else if (ctype > 0 && ctype < CONSTRAINT_CODES.length) {
      if (ctype === 1 || cdate) task.constraint = { type: CONSTRAINT_CODES[ctype], ...(ctype === 1 ? {} : { date: cdate }) };
      else skip('"' + CONSTRAINTS[ctype] + '" constraints without a date: the file gives no date to hold the task to');
    }
    const work = durationMinutes(text(t, 'Work'), dayMinutes), priority = Number(text(t, 'Priority'));
    if (work > 0) task.work = work;
    if (Number.isInteger(priority) && priority !== 500 && priority >= 0 && priority <= 1000) task.priority = priority;
    if (money(text(t, 'FixedCost')) > 0) task.costs = [{ name: 'Fixed cost', amount: money(text(t, 'FixedCost')), kind: 'fixed' }];
    const b = kids(t, 'Baseline').find(x => (text(x, 'Number') || '0') === '0');
    if (b && text(b, 'Start') && text(b, 'Finish')) baseline.push({ ref: uid, start: text(b, 'Start').slice(0, 10), finish: text(b, 'Finish').slice(0, 10), duration: durationMinutes(text(b, 'Duration'), dayMinutes), cost: money(text(b, 'Cost')) });
    if (kids(t, 'Baseline').some(x => (text(x, 'Number') || '0') !== '0')) skip('baselines 1 to 10: the plan takes the main baseline (Baseline) only');
    const lines = kids(t, 'ExtendedAttribute').filter(x => text(x, 'Value')).map(x => (fieldName.get(text(x, 'FieldID')) || 'Custom field ' + text(x, 'FieldID')) + ': ' + text(x, 'Value'));
    const actualWork = durationMinutes(text(t, 'ActualWork'), dayMinutes), cost = money(text(t, 'Cost')), actualCost = money(text(t, 'ActualCost'));
    if (actualWork > 0) lines.push('Actual work: ' + hours(actualWork));
    if (cost > 0) lines.push('Cost: ' + amount(cost));
    if (actualCost > 0) lines.push('Actual cost: ' + amount(actualCost));
    details.set(uid, { notes: text(t, 'Notes'), lines, people: [] });
    tasks.push(task);
    for (const p of kids(t, 'PredecessorLink')) {
      const fmt = Number(text(p, 'LagFormat'));
      if (fmt === 19 || fmt === 20) { skip('percentage lags: the plan has lags in working time only, so these links have no lag'); }
      else if (ELAPSED.has(fmt)) skip('elapsed lags: the plan has lags in working time only, so they count working time');
      links.push({ from: text(p, 'PredecessorUID'), to: uid, type: MS_LINK[Number(text(p, 'Type') || 1)] ?? 'FS', lag: fmt === 19 || fmt === 20 ? 0 : Math.round(Number(text(p, 'LinkLag') || 0) / 10) });
    }
  }
  // ---- resources: people stay names (placeholders) for the planner to match; cost and material resources become task costs ----
  const summary = new Set(tasks.filter((t, i) => tasks[i + 1]?.level > t.level).map(t => t.ref)), byRef = new Map(tasks.map(t => [t.ref, t]));
  const res = new Map(), people = new Set();
  for (const r of kids(kid(root, 'Resources'), 'Resource')) res.set(text(r, 'UID'), { name: text(r, 'Name').trim() || 'Resource ' + text(r, 'UID'), type: text(r, 'Type') || '1' });
  for (const a of kids(kid(root, 'Assignments'), 'Assignment')) {
    const t = byRef.get(text(a, 'TaskUID')), r = res.get(text(a, 'ResourceUID'));
    if (!t || !r) continue; // the "unassigned" placeholder (-65535) and assignments to rows that were left out
    const units = Math.max(0, Math.min(1000, Math.round((Number(text(a, 'Units') || 1)) * 100)));
    if (r.type === '1') details.get(t.ref).people.push(r.name + ' ' + units + '%');
    if (summary.has(t.ref)) { skip('assignments on summary tasks: a summary gets its work and cost from its subtasks (its description lists them)'); continue; }
    if (r.type !== '1') { // 0 material, 2 cost
      (t.costs ??= []).push({ name: r.name, amount: money(text(a, 'Cost')), kind: r.type === '0' ? 'material' : 'fixed' });
      continue;
    }
    const list = (t.assignments ??= []), id = 'file:' + r.name;
    if (list.some(x => x.resource === id)) continue;
    people.add(r.name);
    list.push({ resource: id, units });
  }
  // Jira has one assignee: the person with the most units is primary (the first on a tie), the others contribute.
  for (const t of tasks) if (t.assignments) t.assignments = t.assignments.map((a, i) => ({ ...a, i })).sort((a, b) => b.units - a.units || a.i - b.i).map(({ i, ...a }, n) => ({ ...a, role: n ? 'contributor' : 'primary' }));
  for (const t of tasks) if (summary.has(t.ref) && t.costs) { delete t.costs; skip('fixed costs on summary tasks: a summary gets its cost from its subtasks'); }
  for (const t of tasks) {
    const d = details.get(t.ref), lines = [...(d.people.length ? ['People: ' + d.people.join(', ')] : []), ...d.lines];
    const description = [d.notes, lines.length ? 'From Microsoft Project:\n' + lines.map(l => '- ' + l).join('\n') : ''].filter(Boolean).join('\n\n');
    if (description) t.description = description;
  }
  const refs = new Set(tasks.map(t => t.ref));
  return {
    name: text(root, 'Title') || text(root, 'Name'), projectStart: text(root, 'StartDate').slice(0, 10) || undefined, calendar, tasks,
    links: links.filter(l => refs.has(l.from) && l.from !== l.to), baseline, people: [...people],
    skipped: [...skipped].map(([what, n]) => n + ' × ' + what)
  };
}

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const tag = (name, v) => (v === undefined || v === null || v === '' ? '' : '<' + name + '>' + esc(v) + '</' + name + '>');

/** MSPDI document for a scheduled plan. `name` is the project title; `directory` ([{ id, name }]) names the people assigned; placeholders export their name. */
export function toMspdi(plan, result, name = 'Project plan', directory = []) {
  const { cal } = result, rows = outline(plan.tasks.filter(t => !t.excluded && !t.external)), uid = new Map(rows.map((r, i) => [r.task.id, i + 1]));
  const hm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0') + ':00';
  const at = (w, end) => { const t = cal.timeOf(w, end); return t.date + 'T' + hm(Math.min(t.minute, 1439)); };
  const c = plan.calendar;
  const weekDays = c.week.map((m, i) => '<WeekDay><DayType>' + (i + 1) + '</DayType><DayWorking>' + (m ? 1 : 0) + '</DayWorking>' +
    (m ? '<WorkingTimes><WorkingTime><FromTime>' + hm(c.dayStart) + '</FromTime><ToTime>' + hm(Math.min(c.dayStart + m, 1439)) + '</ToTime></WorkingTime></WorkingTimes>' : '') + '</WeekDay>').join('');
  const exceptions = c.holidays.map(d => '<Exception><TimePeriod><FromDate>' + d + 'T00:00:00</FromDate><ToDate>' + d + 'T23:59:00</ToDate></TimePeriod><Occurrences>1</Occurrences><Name>Holiday</Name><Type>1</Type><DayWorking>0</DayWorking></Exception>').join('');
  const people = new Map(), assignments = [];
  const constraintXml = t => {
    if (t.mode === 'manual') return tag('ConstraintType', 0);
    const c = t.constraint?.type && t.constraint.type !== 'ASAP' ? t.constraint : t.snet ? { type: 'SNET', date: t.snet } : null;
    return tag('ConstraintType', c ? CONSTRAINT_CODES.indexOf(c.type) : 0) + (c?.date ? tag('ConstraintDate', c.date + 'T00:00:00') : '');
  };
  const tasks = rows.map((r, i) => {
    const t = r.task, s = result.byId.get(t.id);
    if (!s) return '';
    const work = r.summary ? 0 : t.work ?? workOf(t), fixed = r.summary ? 0 : (t.costs ?? []).reduce((a, c) => a + (c.amount ?? 0), 0);
    if (!r.summary) for (const a of t.assignments ?? []) {
      if (!people.has(a.resource)) people.set(a.resource, people.size + 1);
      assignments.push(tag('UID', assignments.length + 1) + tag('TaskUID', i + 1) + tag('ResourceUID', people.get(a.resource)) + tag('Units', (a.units ?? 100) / 100));
    }
    const preds = plan.links.filter(l => l.to === t.id && uid.has(l.from)).map(l => '<PredecessorLink><PredecessorUID>' + uid.get(l.from) + '</PredecessorUID><Type>' + TO_MS[LINK_TYPES.includes(l.type) ? l.type : 'FS'] + '</Type><LinkLag>' + l.lag * 10 + '</LinkLag><LagFormat>7</LagFormat></PredecessorLink>').join('');
    return '<Task>' + tag('UID', i + 1) + tag('ID', i + 1) + tag('Name', t.name) + tag('Type', { 'fixed-duration': 1, 'fixed-work': 2 }[t.taskType] ?? 0) + tag('WBS', r.wbs) + tag('OutlineNumber', r.wbs) + tag('OutlineLevel', r.depth + 1) + tag('Priority', t.priority ?? 500) +
      tag('Start', at(s.start, false)) + tag('Finish', at(s.finish, s.finish > s.start)) + tag('Duration', pt(s.finish - s.start)) + '<DurationFormat>7</DurationFormat>' + (work ? tag('Work', pt(work)) : '') +
      tag('EffortDriven', t.effortDriven ? 1 : 0) + tag('Milestone', t.milestone ? 1 : 0) + tag('Summary', r.summary ? 1 : 0) + tag('Manual', t.mode === 'manual' ? 1 : 0) +
      (fixed ? tag('FixedCost', Math.round(fixed * 100)) : '') + tag('PercentComplete', t.done ? 100 : t.progress ?? 0) + constraintXml(t) +
      (t.deadline ? tag('Deadline', t.deadline + 'T' + hm(Math.min(c.dayStart + c.dayMinutes, 1439))) : '') + (t.key ? tag('Hyperlink', t.key) : '') + preds + '</Task>';
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Project xmlns="http://schemas.microsoft.com/project">' + tag('Name', name) + tag('Title', name) +
    tag('StartDate', plan.projectStart + 'T' + hm(c.dayStart)) + tag('MinutesPerDay', c.dayMinutes) + tag('MinutesPerWeek', c.week.reduce((a, b) => a + b, 0)) + '<CalendarUID>1</CalendarUID>' +
    '<Calendars><Calendar><UID>1</UID><Name>Standard</Name><IsBaseCalendar>1</IsBaseCalendar><WeekDays>' + weekDays + '</WeekDays><Exceptions>' + exceptions + '</Exceptions></Calendar></Calendars>' +
    '<Tasks>' + tasks + '</Tasks>' +
    '<Resources>' + [...people].map(([id, uid]) => '<Resource>' + tag('UID', uid) + tag('ID', uid) + tag('Name', directory.find(r => r.id === id)?.name ?? id.replace(/^file:/, '')) + tag('Type', 1) + '</Resource>').join('') + '</Resources>' +
    '<Assignments>' + assignments.map(a => '<Assignment>' + a + '</Assignment>').join('') + '</Assignments></Project>\n';
}

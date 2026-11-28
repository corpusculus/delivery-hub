// DHTMLX Gantt adapter. DHTMLX only draws and reports gestures; every edit becomes a command, and every date comes from our engine.
import { gantt } from 'dhtmlx-gantt';
import 'dhtmlx-gantt/codebase/dhtmlxgantt.css';
import { esc } from '../common/ui.js';
import { progressOf } from '../../src/scheduler/schedule.js';

const TO_DHX = { FS: '0', SS: '1', FF: '2', SF: '3' }, FROM_DHX = { 0: 'FS', 1: 'SS', 2: 'FF', 3: 'SF' };
const pad = n => String(n).padStart(2, '0');
export const isoOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const localDate = (iso, minute = 0) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, 0, minute); };
const round2 = v => Math.round(v * 100) / 100;

/** "5", "5d", "4h", "2w", "30m" → working minutes (days and weeks use the calendar's day length). */
export function parseDuration(text, dayMinutes) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(d|day|days|h|hr|hrs|hours?|w|wk|weeks?|m|min|mins?)?\s*$/i.exec(String(text));
  if (!m) return NaN;
  const n = Number(m[1].replace(',', '.')), u = (m[2] ?? 'd').toLowerCase()[0];
  return Math.round(u === 'h' ? n * 60 : u === 'w' ? n * 5 * dayMinutes : u === 'm' ? n : n * dayMinutes);
}
export const formatDays = (minutes, dayMinutes) => round2(minutes / dayMinutes) + 'd';
const lagText = (lag, per) => (lag ? (lag > 0 ? '+' : '−') + round2(Math.abs(lag) / per) + 'd' : '');
export const linkText = (l, label, per) => label(l.from) + (l.type !== 'FS' || l.lag ? ' ' + l.type + lagText(l.lag, per) : '');

/**
 * Predecessor text ("ADMS-3, ADMS-4 SS+2d, #12 FF-1d") → [{ from, type, lag }]. Tasks are named by Jira key or #row.
 * Throws with a readable message for anything it cannot read.
 */
export function parsePredecessors(text, findTask, dayMinutes) {
  return String(text).split(/[,;]/).map(s => s.trim()).filter(Boolean).map(part => {
    const m = /^(#?\d+|[A-Za-z][A-Za-z0-9_]*-\d+)\s*(FS|SS|FF|SF)?\s*(?:([+\-−])\s*(\d+(?:[.,]\d+)?)\s*(d|h|w)?)?$/i.exec(part);
    if (!m) throw new Error('Could not read "' + part + '". Write predecessors like ADMS-3, ADMS-4 SS+2d or #12 FF-1d.');
    const from = findTask(m[1].toUpperCase());
    if (!from) throw new Error('No task ' + m[1] + ' in this plan.');
    const lag = m[4] ? parseDuration(m[4] + (m[5] ?? 'd'), dayMinutes) * (m[3] === '+' ? 1 : -1) : 0;
    return { from, type: (m[2] ?? 'FS').toUpperCase(), lag };
  });
}

/** Grid columns users can show; `on` = shown by default. */
export const COLUMNS = [
  { name: 'wbs', label: 'WBS', width: 56, on: true },
  { name: 'key', label: 'Key', width: 78, on: true },
  { name: 'text', label: 'Task name', width: 220, on: true, tree: true },
  { name: 'dur', label: 'Duration', width: 66, on: true, align: 'right' },
  { name: 'start', label: 'Start', width: 96, on: true },
  { name: 'finish', label: 'Finish', width: 96, on: true },
  { name: 'preds', label: 'Predecessors', width: 120, on: true },
  { name: 'slack', label: 'Total slack', width: 70, on: false, align: 'right' },
  { name: 'free', label: 'Free slack', width: 70, on: false, align: 'right' },
  { name: 'mode', label: 'Mode', width: 64, on: false },
  { name: 'deadline', label: 'Deadline', width: 96, on: false },
  { name: 'pct', label: '% done', width: 56, on: false, align: 'right' },
  { name: 'status', label: 'Status', width: 90, on: false },
  { name: 'assignee', label: 'Assignee', width: 110, on: false },
  { name: 'work', label: 'Estimate (h)', width: 76, on: false, align: 'right' },
  { name: 'actual', label: 'Logged (h)', width: 72, on: false, align: 'right' },
  { name: 'bstart', label: 'Baseline start', width: 90, on: false },
  { name: 'bfinish', label: 'Baseline finish', width: 90, on: false },
  { name: 'bvar', label: 'Finish variance', width: 80, on: false, align: 'right' }
];
const EDITORS = { text: 'text', dur: 'text', start: 'date', finish: 'date', preds: 'text', deadline: 'date', pct: 'number', mode: 'select' };

const ZOOM = [
  { name: 'day', scale_height: 44, min_column_width: 28, scales: [{ unit: 'month', step: 1, format: '%F %Y' }, { unit: 'day', step: 1, format: '%j' }] },
  { name: 'week', scale_height: 44, min_column_width: 60, scales: [{ unit: 'month', step: 1, format: '%F %Y' }, { unit: 'week', step: 1, format: 'W%W' }] },
  { name: 'month', scale_height: 44, min_column_width: 70, scales: [{ unit: 'year', step: 1, format: '%Y' }, { unit: 'month', step: 1, format: '%M' }] },
  { name: 'quarter', scale_height: 44, min_column_width: 80, scales: [{ unit: 'year', step: 1, format: '%Y' }, { unit: 'quarter', step: 1, format: d => 'Q' + (Math.floor(d.getMonth() / 3) + 1) }] },
  { name: 'year', scale_height: 44, min_column_width: 80, scales: [{ unit: 'year', step: 1, format: '%Y' }] }
];

export function createChart(el, on) {
  if (import.meta.env.DEV) window.gantt = gantt; // for poking at the chart from the console
  let cur = null, shapeKey = '', zoom = 'week';
  const rowOf = id => cur.result.byId.get(String(id)), taskOf = id => cur.byId.get(String(id));
  const per = () => cur.plan.calendar.dayMinutes;
  const cmd = c => on.command(c);

  gantt.plugins({ keyboard_navigation: true, tooltip: true });
  Object.assign(gantt.config, {
    work_time: false, duration_unit: 'minute', duration_step: 1, round_dnd_dates: false, auto_types: false, open_tree_initially: true,
    details_on_dblclick: false, details_on_create: false, show_unscheduled: true, drag_project: false, drag_links: true, drag_progress: true, drag_resize: true, drag_move: true,
    row_height: 30, bar_height: 18, scale_height: 44, grid_width: 660, min_column_width: 40, sort: true, keyboard_navigation_cells: true,
    show_errors: false, smart_rendering: true, fit_tasks: true, autoscroll: true, inline_editors_date_processing: 'keepDates', inherit_scale_class: true
  });
  gantt.config.layout = {
    css: 'gantt_container',
    cols: [
      { width: 660, min_width: 280, rows: [{ view: 'grid', scrollX: 'gridScroll', scrollable: true, scrollY: 'scrollVer' }, { view: 'scrollbar', id: 'gridScroll', group: 'horizontal' }] },
      { resizer: true, width: 1 },
      { rows: [{ view: 'timeline', scrollX: 'scrollHor', scrollY: 'scrollVer' }, { view: 'scrollbar', id: 'scrollHor', group: 'horizontal' }] },
      { view: 'scrollbar', id: 'scrollVer' }
    ]
  };
  gantt.ext.zoom.init({ levels: ZOOM });

  // ---- templates ----
  gantt.templates.task_class = (s, e, t) => {
    const r = rowOf(t.id), task = taskOf(t.id);
    return [cur.critical && r?.critical ? 'crit' : '', task?.mode === 'manual' ? 'manual' : '', task?.done ? 'done' : ''].join(' ');
  };
  gantt.templates.grid_row_class = (s, e, t) => {
    const r = rowOf(t.id), task = taskOf(t.id);
    return [r?.warnings.length ? 'has-warn' : '', r?.warnings.some(w => /^Overdue|after its deadline/.test(w)) ? 'late' : '', task?.excluded ? 'excluded' : '', String(t.id).startsWith('new:') ? 'new' : ''].join(' ');
  };
  gantt.templates.link_class = l => (cur.critical && rowOf(l.source)?.critical && rowOf(l.target)?.critical ? 'crit' : '');
  gantt.templates.task_text = (s, e, t) => (t.type === 'milestone' ? '' : esc(t.text));
  gantt.templates.rightside_text = (s, e, t) => esc(t.type === 'milestone' ? t.text : t.assignee || '');
  const off = d => !cur || !cur.result.cal.isWorking(isoOf(d));
  gantt.templates.timeline_cell_class = (t, d) => (zoom === 'day' && off(d) ? 'off' : '');
  gantt.templates.scale_cell_class = d => (zoom === 'day' && off(d) ? 'off' : '');
  gantt.templates.tooltip_text = (s, e, t) => {
    const r = rowOf(t.id), task = taskOf(t.id);
    if (!r) return esc(t.text);
    return '<b>' + esc((task.key ? task.key + ' ' : '') + task.name) + '</b><br>' + r.startDate + ' → ' + r.finishDate + ' · ' + formatDays(r.finish - r.start, per()) +
      '<br>Total slack ' + formatDays(r.ts, per()) + (r.critical ? ' · critical' : '') + r.warnings.map(w => '<br>⚠ ' + esc(w)).join('');
  };

  // ---- gestures → commands ----
  gantt.attachEvent('onBeforeTaskDisplay', id => !cur?.visible || cur.visible.has(String(id)));
  gantt.attachEvent('onBeforeLightbox', () => false);
  gantt.attachEvent('onTaskDblClick', id => { if (id) on.details(String(id)); return false; });
  gantt.attachEvent('onTaskSelected', id => on.select(String(id)));
  gantt.attachEvent('onTaskOpened', id => { cur.open.set(String(id), true); return true; });
  gantt.attachEvent('onTaskClosed', id => { cur.open.set(String(id), false); return true; });
  gantt.attachEvent('onBeforeTaskDrag', (id, mode) => { const r = rowOf(id); return !!r && !r.summary && !(mode === 'resize' && taskOf(id).milestone); });
  gantt.attachEvent('onAfterTaskDrag', (id, mode) => {
    const t = gantt.getTask(id), task = taskOf(id), r = rowOf(id), cal = cur.result.cal;
    if (mode === 'progress') return cmd({ kind: 'set', id: task.id, field: 'progress', value: Math.round(t.progress * 100) });
    // Drags snap to whole days: Jira dates are days.
    const startIso = isoOf(new Date(t.start_date.getTime() + 3 * 3600e3)), dateField = task.mode === 'manual' ? 'start' : 'snet';
    if (mode === 'move') return cmd({ kind: 'set', id: task.id, field: dateField, value: startIso });
    if (mode === 'resize') {
      const finishIso = isoOf(new Date(t.end_date.getTime() - 3 * 3600e3)), startMoved = startIso !== r.startDate;
      const start = startMoved ? cal.toWork(startIso) : r.start, duration = Math.max(0, cal.toWorkEnd(finishIso) - start);
      return cmd({ kind: 'batch', cmds: [...(startMoved ? [{ kind: 'set', id: task.id, field: dateField, value: startIso }] : []), { kind: 'set', id: task.id, field: 'duration', value: duration }] });
    }
  });
  gantt.attachEvent('onBeforeLinkAdd', (id, l) => { cmd({ kind: 'link', from: String(l.source), to: String(l.target), type: FROM_DHX[l.type] ?? 'FS', lag: 0 }); return false; });
  gantt.attachEvent('onLinkDblClick', id => { const l = gantt.getLink(id); on.editLink(String(l.source), String(l.target)); return false; });
  gantt.attachEvent('onBeforeLinkDelete', () => false);
  gantt.attachEvent('onBeforeTaskDelete', () => false);

  const editors = gantt.ext.inlineEditors;
  editors.attachEvent('onBeforeEditStart', s => { const r = rowOf(s.id); return !!r || s.columnName === 'text'; });
  editors.attachEvent('onBeforeSave', s => {
    const task = taskOf(s.id), r = rowOf(s.id), cal = cur.result.cal, v = s.newValue;
    try {
      switch (s.columnName) {
        case 'text': cmd({ kind: 'set', id: task.id, field: 'name', value: String(v).trim() }); break;
        case 'dur': {
          const m = parseDuration(v, per());
          if (!Number.isFinite(m)) throw new Error('Write a duration like 5, 5d, 4h or 2w.');
          if (m === 0 && !task.milestone) cmd({ kind: 'batch', cmds: [{ kind: 'set', id: task.id, field: 'duration', value: 0 }, { kind: 'set', id: task.id, field: 'milestone', value: true }] });
          else cmd({ kind: 'batch', cmds: [{ kind: 'set', id: task.id, field: 'duration', value: m }, ...(task.milestone && m > 0 ? [{ kind: 'set', id: task.id, field: 'milestone', value: false }] : [])] });
          break;
        }
        case 'start': if (v instanceof Date) cmd({ kind: 'set', id: task.id, field: task.mode === 'manual' ? 'start' : 'snet', value: isoOf(v) }); break;
        case 'finish': if (v instanceof Date && r) cmd({ kind: 'set', id: task.id, field: 'duration', value: Math.max(0, cal.toWorkEnd(isoOf(v)) - r.start) }); break;
        case 'deadline': cmd({ kind: 'set', id: task.id, field: 'deadline', value: v instanceof Date ? isoOf(v) : undefined }); break;
        case 'pct': cmd({ kind: 'set', id: task.id, field: 'progress', value: Math.max(0, Math.min(100, Math.round(Number(v) || 0))) }); break;
        case 'mode': cmd({ kind: 'batch', cmds: [{ kind: 'set', id: task.id, field: 'mode', value: v }, ...(v === 'manual' && r ? [{ kind: 'set', id: task.id, field: 'start', value: r.startDate }] : [])] }); break;
        case 'preds': on.setPredecessors(task.id, String(v)); break;
      }
    } catch (e) { on.error(e.message); }
    return false;
  });

  // ---- overlay: today line and baseline bars (paid DHTMLX layers, drawn by hand) ----
  const overlay = document.createElement('div');
  overlay.className = 'pp-overlay';
  function drawOverlay() {
    const data = gantt.$task_data;
    if (!data || !cur) return;
    if (overlay.parentNode !== data) data.append(overlay);
    const h = data.scrollHeight, now = new Date();
    let html = '<div class="pp-today" style="left:' + gantt.posFromDate(now) + 'px;height:' + h + 'px"></div>';
    if (cur.baseline) {
      const { y, inner_height } = gantt.getScrollState(), rh = gantt.config.row_height, from = Math.max(0, Math.floor(y / rh) - 2), to = Math.ceil((y + inner_height) / rh) + 2;
      const c = cur.plan.calendar;
      for (let i = from; i <= to; i++) {
        const t = gantt.getTaskByIndex(i), b = t && cur.baseline.get(String(t.id));
        if (!b) continue;
        const top = gantt.getTaskTop(t.id) + rh - 5, left = gantt.posFromDate(localDate(b[1], c.dayStart));
        html += b[3] === 0 ? '<div class="pp-base ms" style="left:' + left + 'px;top:' + (top - 3) + 'px"></div>'
          : '<div class="pp-base" style="left:' + left + 'px;top:' + top + 'px;width:' + Math.max(2, gantt.posFromDate(localDate(b[2], c.dayStart + c.dayMinutes)) - left) + 'px"></div>';
      }
    }
    overlay.innerHTML = html;
  }
  gantt.attachEvent('onDataRender', drawOverlay);
  gantt.attachEvent('onGanttScroll', drawOverlay);

  // ---- data ----
  function rowsFor(plan, result, baseline, labelOf) {
    const cal = result.cal, p = plan.calendar.dayMinutes;
    const at = (w, end) => { const t = cal.timeOf(w, end); return localDate(t.date, t.minute); };
    const outlineRows = [...result.rows, ...plan.tasks.filter(t => t.excluded).map(t => ({ task: t, wbs: '', depth: 0, summary: false }))];
    return outlineRows.map((o, seq) => {
      const t = o.task, r = result.byId.get(t.id), b = baseline?.get(t.id);
      const preds = plan.links.filter(l => l.to === t.id).map(l => linkText(l, labelOf, p)).join(', ');
      const row = {
        id: t.id, text: t.name, parent: t.excluded || t.parent == null || !cur.byId.has(t.parent) ? 0 : t.parent, open: cur.open.get(t.id) ?? true,
        type: o.summary ? 'project' : t.milestone ? 'milestone' : 'task', seq, wbs: o.wbs, key: t.key ?? '', assignee: t.assignee,
        preds, mode: t.mode === 'manual' ? 'manual' : 'auto', status: t.status ?? '', work: t.estimate ? round2(t.estimate / 60) : '', actual: t.spent ? round2(t.spent / 60) : '',
        deadline_d: t.deadline ? localDate(t.deadline) : null, pct: o.summary ? progressOf(plan, t.id, result) : t.done ? 100 : t.progress ?? 0
      };
      if (!r) return { ...row, unscheduled: true, start_date: localDate(plan.projectStart), end_date: localDate(plan.projectStart), dur: '', slack: '', free: '' };
      // A milestone after a predecessor sits at the end of that day (17:00), not at the next day's start.
      const end = r.finish > r.start ? at(r.finish, true) : at(r.start, r.finishDate !== cal.dateOf(r.start));
      Object.assign(row, {
        start_date: r.finish > r.start ? at(r.start) : end, end_date: end, duration: r.finish - r.start, progress: row.pct / 100,
        dur: r.finish - r.start, start_d: localDate(r.startDate), finish_d: localDate(r.finishDate), slack: r.ts, free: r.fs,
        bstart: b?.[1] ?? '', bfinish: b?.[2] ?? '', bvar: b ? Math.round((cal.toWorkEnd(r.finishDate) - cal.toWorkEnd(b[2])) / p * 100) / 100 : ''
      });
      return row;
    });
  }

  function columnsFor(names) {
    const p = () => per();
    const tpl = {
      wbs: t => esc(t.wbs), key: t => esc(t.key || (String(t.id).startsWith('new:') ? 'new' : '')), text: t => esc(t.text),
      dur: t => (t.dur === '' ? '' : formatDays(t.dur, p())), start: t => (t.unscheduled ? '' : isoOf(t.start_d)), finish: t => (t.unscheduled ? '' : isoOf(t.finish_d)),
      preds: t => esc(t.preds), slack: t => (t.slack === '' ? '' : formatDays(t.slack, p())), free: t => (t.free === '' ? '' : formatDays(t.free, p())),
      mode: t => (t.mode === 'manual' ? 'Manual' : 'Auto'), deadline: t => (t.deadline_d ? isoOf(t.deadline_d) : ''), pct: t => t.pct + '%',
      status: t => esc(t.status), assignee: t => esc(t.assignee), work: t => t.work, actual: t => t.actual, bstart: t => t.bstart, bfinish: t => t.bfinish,
      bvar: t => (t.bvar === '' ? '' : (t.bvar > 0 ? '+' : '') + t.bvar + 'd')
    };
    const mapTo = { text: 'text', dur: 'dur_text', start: 'start_d', finish: 'finish_d', preds: 'preds', deadline: 'deadline_d', pct: 'pct', mode: 'mode' };
    const sortBy = { wbs: 'seq', dur: 'dur', start: 'start_d', finish: 'finish_d', slack: 'slack', free: 'free', deadline: 'deadline_d', pct: 'pct' };
    return COLUMNS.filter(c => names.includes(c.name)).map(c => ({
      name: c.name, label: c.label, width: c.width, align: c.align ?? 'left', tree: !!c.tree, resize: true, template: tpl[c.name],
      sort: (a, b) => { const k = sortBy[c.name] ?? c.name, x = a[k] ?? '', y = b[k] ?? ''; return x > y ? 1 : x < y ? -1 : 0; },
      ...(EDITORS[c.name] ? { editor: { type: EDITORS[c.name], map_to: mapTo[c.name], ...(c.name === 'mode' ? { options: [{ key: 'auto', label: 'Auto' }, { key: 'manual', label: 'Manual' }] } : {}) } } : {})
    }));
  }

  let inited = false, columnNames = '';
  return {
    /** state = { plan, result, baseline (Map id → row) | null, critical, visible (Set) | null, columns (names) } */
    render(state) {
      const byId = new Map(state.plan.tasks.map(t => [t.id, t]));
      cur = { ...state, byId, open: cur?.open ?? new Map() };
      const label = id => { const t = byId.get(id); return t?.key || '#' + ((state.result.rows.findIndex(r => r.task.id === id) + 1) || '?'); };
      const rows = rowsFor(state.plan, state.result, state.baseline, label);
      for (const r of rows) r.dur_text = r.dur === '' ? '' : formatDays(r.dur, state.plan.calendar.dayMinutes);
      const links = state.plan.links.filter(l => byId.has(l.from) && byId.has(l.to)).map(l => ({ id: l.from + '>' + l.to, source: l.from, target: l.to, type: TO_DHX[l.type] ?? '0' }));
      if (state.columns.join() !== columnNames) { columnNames = state.columns.join(); gantt.config.columns = columnsFor(state.columns); if (inited) gantt.render(); }
      if (!inited) { el.innerHTML = ''; gantt.init(el); gantt.ext.zoom.setLevel(zoom); inited = true; }
      // Same rows and links: update in place (keeps scroll and selection). Otherwise reload the data.
      const shape = rows.map(r => r.id + ':' + r.parent + ':' + r.type).join('|') + '#' + links.map(l => l.id + l.type).join('|');
      const sel = gantt.getSelectedId();
      if (shape === shapeKey) {
        for (const r of rows) Object.assign(gantt.getTask(r.id), r);
        gantt.refreshData();
      } else {
        const { x, y } = gantt.getScrollState();
        shapeKey = shape;
        gantt.clearAll();
        gantt.parse({ data: rows, links });
        gantt.scrollTo(x, y);
        if (sel && gantt.isTaskExists(sel)) gantt.selectTask(sel);
      }
      drawOverlay();
    },
    setZoom(level) { zoom = level; gantt.ext.zoom.setLevel(level); drawOverlay(); },
    showToday() { gantt.showDate(new Date()); },
    selected: () => (gantt.getSelectedId() == null ? null : String(gantt.getSelectedId())),
    select(id) { if (gantt.isTaskExists(id)) { gantt.selectTask(id); gantt.showTask(id); } },
    // After the toolbar click has finished, or the button keeps focus and the editor closes at once.
    editName(id) { if (gantt.isTaskExists(id)) { gantt.showTask(id); setTimeout(() => gantt.ext.inlineEditors.startEdit(id, 'text'), 50); } },
    /** Which tasks are shown: a Set of ids, or null for all. */
    filter(visible) { cur.visible = visible; gantt.refreshData(); drawOverlay(); },
    isEditing: () => gantt.ext.inlineEditors.isVisible()
  };
}

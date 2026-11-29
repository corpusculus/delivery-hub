# Reserved Time and Production Fridays Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Delivery Hub Teams keeps each person's overhead, other Jira work and monthly support free as "Reserved" slots,
so PMs see real free time, and never plans production work on a Friday.

**Architecture:** A pure `reserveOf(state)` in the shared model turns overhead, `state.external` and monthly loads into
hours per person per week. `schedule()` places them as whole slots (Fridays first, remainder carried to the next week) after
started and fixed work and before the queue; queued tasks pause over reserved slots, and production tasks over Fridays. Each
planned task records its actual slots (`at`) so the calendar and capacity draw exactly what was planned. The server sends
PMs and members only the weekly hours (`state.reserve`), not the Jira work behind them.

**Tech Stack:** Vanilla JS (ES modules), Vitest, Forge (`@forge/resolver`, KVS). App: `apps/teams`.

Design: [2026-11-29-reserved-time-design.md](2026-11-29-reserved-time-design.md).

**Conventions:** run everything from `apps/teams`. Test command: `npx vitest run` (100 tests pass before starting).
Slots: `slotHours` each (default 4 h), `spd` = slots per day, `weekSlots` = 5 × spd; workday index `d = floor(slot / spd)`,
`d % 5 === 4` is Friday (plan start is always a Monday). Commits: only when the user asks; each task ends with a green suite.

---

### Task 1: Settings — overhead hours and the "no Fridays" factor flag

**Files:**
- Modify: `src/shared/defaults.js:5-11` (GENERAL)
- Modify: `src/shared/validate.js:46-70` (general), `:76-79` (factors)
- Test: `test/relay.test.js` (new `describe('reserved time settings')` at the end of the file)

**Step 1: Write the failing test**

```js
describe('reserved time settings', () => {
  it('keeps overhead hours per week and the no-Fridays flag on factors', () => {
    const s = sampleSettings();
    s.general.overheadHours = 10;
    s.factors[0].noFriday = true;
    const v = validateSettings(s);
    expect(v.general.overheadHours).toBe(10);
    expect(v.factors[0].noFriday).toBe(true);
    expect(v.factors[1].noFriday).toBe(false);
    expect(() => validateSettings({ ...s, general: { ...s.general, overheadHours: 41 } })).toThrow(/Overhead/);
    expect(GENERAL.overheadHours).toBe(0);
  });
});
```

Check `validateSettings`' signature at `src/shared/validate.js` (top of the exported function) and pass `prev` if it requires one.

**Step 2:** `npx vitest run -t "reserved time settings"` → FAIL (`overheadHours` undefined).

**Step 3: Implement**

`defaults.js` GENERAL: add `overheadHours: 0` after `targetUtilization: 85`.

`validate.js` general object, after `targetUtilization`:
```js
    // Meetings and other time nobody plans, per week; the planner keeps it free as reserved time.
    overheadHours: num(gi.overheadHours ?? 0, 0, 5 * workdayHours, 'Overhead hours per week'),
```
`validate.js` factors map, after `fieldValues`:
```js
    noFriday: !!f.noFriday, // production work: never planned on a Friday
```

**Step 4:** `npx vitest run` → all pass.

---

### Task 2: `take()` with a skip predicate, and actual slots (`at`) on every planned task

No behavior change yet; this makes later tasks possible.

**Files:**
- Modify: `src/shared/model.js:122-130` (take), `:162-239` (schedule)
- Modify: `src/shared/capacity.js:11-22` (slotKinds)
- Modify: `static/planner/main.js:226-249` (board)
- Test: `test/relay.test.js:15-26`

**Step 1: Change the existing test** `plans the demo portfolio in 4h slots` loop body to:

```js
      if (!Number.isFinite(x.start)) continue; // waiting, or after a waiting task
      // The planned slots are the remaining work, all on working time, inside the task's span.
      expect(x.at).toHaveLength(M.remaining(t));
      expect(x.at.every(s => !M.off(x.who, s) && s >= x.start && s < x.end)).toBe(true);
```

**Step 2:** `npx vitest run -t "demo portfolio"` → FAIL (`x.at` undefined).

**Step 3: Implement**

`take`: `skip` becomes a function.
```js
  /** The first n slots person w works, from `start` on, also skipping slots for which `skip(slot)` is true. */
  function take(w, start, n, skip) {
    ...
      if (!off(w, s) && !skip?.(s)) out.push(s);
```

In `schedule()`:
- started: `work = take(w, start, remaining(t), s => away[w].has(s))` and `reservations.set(t.id, { who: w, start, end, at: work })`.
- fixed: `reservations.set(task.id, { who: w, start: fixed.start, end: days.at(-1) + 1, at: days })`.
- hold: `slots.set(t.id, { who: hold.who, start: hold.start, end: hold.end, at: hold.at, ...(prereq > hold.start ? { late: true } : {}) })`.
- queued: `slots.set(t.id, { who: best.who, start: best.work[0], end: best.work.at(-1) + 1, at: best.work })`.

`capacity.js` slotKinds, replace the `if (Number.isFinite(x.start)) {…}` branch:
```js
    if (x.at) {
      // Work first, then buffer, on the slots actually planned: they skip reserved time and, for production, Fridays.
      const n = Math.max(1, M.effectiveWork(t) - M.spent(t));
      x.at.forEach((s, k) => put(s, s + 1, (k < n ? 'work:' : 'buffer:') + t.p));
    } else {
```

`main.js` board(): add next to `add`:
```js
    /** Add a block over each run of consecutive slots in `list` (ascending). */
    function addRuns(list, html) { for (let i = 0; i < list.length; i++) { let j = i; while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++; add(list[i], list[j] + 1, html); i = j; } }
```
- PM other-project tasks: replace `if (x.who === w && Number.isFinite(x.start)) addWorking(x.start, x.end, busy);` with `if (x.who === w && x.at) addRuns(x.at, busy);`
- Own tasks: replace the `workEnd` computation and the two `addWorking` calls with:
```js
      const fixed = state.fixed.some(f => f.taskId === t.id), n = Math.max(1, effectiveWork(t) - spent(t)), at = x.at ?? [];
      ...
      addRuns(at.slice(0, n), card((fixed ? 'meeting fixed ' : '') + (t.actual != null ? 'done' : '') + drag, projects[t.p].name, label + t.name));
      if (at.length > n) addRuns(at.slice(n), card('buffer', 'Buffer', projects[t.p].name + ' · ' + t.name));
```
- Delete `awaySlots`, `gap` and `addWorking` if nothing else uses them (grep inside board()); drop `take` from main.js's imports/destructuring if now unused.

**Step 4:** `npx vitest run` → all pass. `npm run dev`, open `/static/planner/`: the demo calendar looks as before.

---

### Task 3: No production work on Fridays

**Files:**
- Modify: `src/shared/model.js` (helpers after `eligible`, schedule, makeDraft `timing` and `queued`)
- Test: `test/relay.test.js` (new `describe('reserved time')` with a shared setup)

**Step 1: Write the failing tests**

```js
describe('reserved time', () => {
  // Two engineers on one project; Mon 30 Nov 2026 is today and workday 0 (4h slots, 2 per day; Friday = slots 8, 9).
  const setup = (general = {}, extra = {}, today = '2026-11-30') => {
    const settings = sampleSettings();
    settings.general = { ...settings.general, ...general };
    settings.people = settings.people.slice(0, 2).map(p => ({ ...p, skills: [0], days: [0, 1, 2, 3, 4], hoursPerDay: 8 }));
    settings.projects = [{ ...settings.projects[0], name: 'Grid', lead: 0, back: 1, load: 'off', factors: [] }];
    settings.factors = [...settings.factors, { id: 'prod', name: 'Production', multiplier: 1, label: 'production', field: '', fieldValues: '', noFriday: true }];
    const M = createModel(settings, today);
    return { settings, M, state: { ...emptyState(settings), ...extra } };
  };
  const task = (id, slots, more = {}) => ({ id, p: 0, s: 0, type: 0, name: id, work: slots, buffer: 0, rank: 1, deps: [], ready: 0, ...more });

  it('never plans production work on a Friday', () => {
    const { M, state } = setup({}, { tasks: [task('p', 3, { ready: 6, factors: ['prod'] }), task('q', 3, { ready: 6, rank: 2, prefer: 1 })] });
    const plan = M.schedule(state);
    expect(plan.get('p').at).toEqual([6, 7, 10]); // Thursday, then Monday
    expect(plan.get('q').at).toEqual([6, 7, 8]);  // not production: Friday is fine
  });

  it('counts a project factor as production too, and refuses a production fixed start on a Friday', () => {
    const { settings, M, state } = setup({}, { tasks: [task('p', 2, { ready: 8 })] }); // ready on Friday
    settings.projects[0].factors = ['prod'];
    const M2 = createModel(settings, '2026-11-30');
    expect(M2.schedule(state).get('p').at).toEqual([10, 11]); // Monday
    expect(M.schedule(state).get('p').at).toEqual([8, 9]);    // without the factor: Friday
    expect(() => M2.applyOp(state, { kind: 'draft', v: { kind: 'timing', taskId: 'p', stamp: '2026-12-04' } }, { person: 0 })).toThrow(/Fridays/);
    expect(() => M.applyOp(state, { kind: 'draft', v: { kind: 'timing', taskId: 'p', stamp: '2026-12-04' } }, { person: 0 })).not.toThrow();
  });

  it('marks a task added in Delivery Hub Teams as production', () => {
    const { M, state } = setup();
    const { next } = M.applyOp(state, { kind: 'draft', v: { kind: 'queued', p: 0, s: 0, type: 0, name: 'Patch prod', hours: 8, buffer: 0, start: 0, production: 'on' } }, { person: 0 });
    expect(next.tasks.at(-1).factors).toEqual(['prod']);
  });
});
```

**Step 2:** `npx vitest run -t "reserved time"` → FAIL.

**Step 3: Implement** in `model.js`:

After `eligible()`:
```js
  // Production work (a factor with noFriday, on the issue or its project) is never planned on a Friday.
  const noFriday = new Set((settings.factors ?? []).filter(f => f.noFriday).map(f => f.id));
  const production = t => noFriday.size > 0 && [...(t.factors ?? []), ...(projects[t.p]?.factors ?? [])].some(id => noFriday.has(id));
  const friday = s => Math.floor(s / spd) % 5 === 4;
  const fridays = t => (production(t) ? friday : null);
```
schedule():
- started: `take(w, start, remaining(t), s => away[w].has(s) || (production(t) && friday(s)))`
- fixed: both `take(c, fixed.start, duration(task))` and `take(w, fixed.start, duration(task))` get `, fridays(task)`.
- queued: both `take(...)` calls in the eligible loop get `, fridays(t)` (Task 5 widens this).

makeDraft `timing`, right after `const start = …`:
```js
        if (production(t) && friday(start)) throw new UserError('No production work on Fridays. Choose another day for ' + t.name + '.');
```
makeDraft `queued`/`urgent` task object, after the `prefer` spread:
```js
        ...(v.production && noFriday.size ? { factors: [[...noFriday][0]] } : {})
```
Export `production` from the returned object (the planner form uses `noFriday` via settings, not this).

**Step 4:** `npx vitest run` → all pass.

---

### Task 4: `reserveOf(state)` — reserved hours per person and week

**Files:**
- Modify: `src/shared/model.js` (import, constant, function, export)
- Test: `test/relay.test.js` (inside `describe('reserved time')`)

**Step 1: Write the failing tests**

```js
  const row = (M, state, who, week) => M.reserve(state).find(r => r.who === who && r.week === week);

  it('reserves overhead per week, less for time off and before today', () => {
    const { M, state } = setup({ overheadHours: 10 }, { leave: [{ who: 0, start: 0, len: 4 }] }); // person 0 off Mon–Tue
    expect(row(M, state, 0, 0).parts.overhead).toBeCloseTo(6);
    expect(row(M, state, 1, 0).parts.overhead).toBeCloseTo(10);
    const late = setup({ overheadHours: 10 }, {}, '2026-12-02'); // Wednesday
    expect(row(late.M, late.state, 1, 0).parts.overhead).toBeCloseTo(6);
  });

  it('spreads other Jira work to its due date; overdue work counts today', () => {
    const { M, state } = setup({}, { external: [{ key: 'OPS-1', who: 1, hours: 10, to: '2026-12-04' }, { key: 'OPS-2', who: 0, hours: 3, to: '2026-11-01' }] });
    expect(row(M, state, 1, 0).parts.other).toBeCloseTo(10);
    expect(row(M, state, 1, 1)).toBeUndefined();
    expect(row(M, state, 0, 0).parts.other).toBeCloseTo(3);
  });

  it('gives monthly support to the lead, and to the backup while the lead is away', () => {
    // 23 h a month: 23/21 h a day in November (21 weekdays), 1 h a day in December (23). Lead away Mon 30 Nov and Tue 1 Dec.
    const { settings, state } = setup({}, { leave: [{ who: 0, start: 0, len: 4 }] });
    settings.projects[0] = { ...settings.projects[0], load: 'fixed', loadHours: 23 };
    settings.holidays = [];
    const M = createModel(settings, '2026-11-30');
    expect(row(M, state, 1, 0).parts.support).toBeCloseTo(23 / 21 + 1); // backup covers the lead's two days
    expect(row(M, state, 0, 0).parts.support).toBeCloseTo(3);
    expect(row(M, state, 0, 1).parts.support).toBeCloseTo(5);
  });
```

**Step 2:** `npx vitest run -t "reserved time"` → FAIL (`M.reserve` is not a function).

**Step 3: Implement** in `model.js`:

```js
import { monthlyLoad } from './capacity.js';
/** Weeks ahead, from today's week, that reserved time is worked out for. */
export const RESERVE_WEEKS = 26;
```
Inside `createModel`, before `schedule()`:
```js
  /**
   * Hours per person and week the plan keeps free for work it does not schedule: overhead (scaled by the slots the person
   * works), other Jira work (spread over the weekdays to its due date) and monthly support loads (the lead; the backup on days
   * the lead is away). From today on. Returns [{ who, week, hours, parts: { overhead, other, support } }], weeks ascending.
   */
  function reserveOf(state) {
    const d0 = Math.floor(now / spd), d1 = (Math.floor(d0 / 5) + RESERVE_WEEKS) * 5 - 1;
    const away = people.map(() => new Set());
    for (const l of state.leave ?? []) for (let s = l.start; s < l.start + l.len; s++) away[l.who]?.add(s);
    const worked = (w, d) => { let n = 0; for (let s = d * spd; s < (d + 1) * spd; s++) if (!off(w, s) && !away[w].has(s)) n++; return n; };
    const active = w => w != null && people[w] && !people[w].archived;
    const rows = new Map();
    const add = (w, d, part, h) => {
      if (!h || !active(w)) return;
      const week = Math.floor(d / 5), k = w + ':' + week;
      if (!rows.has(k)) rows.set(k, { who: w, week, hours: 0, parts: { overhead: 0, other: 0, support: 0 } });
      const r = rows.get(k); r.parts[part] += h; r.hours += h;
    };
    const perSlot = (g.overheadHours ?? 0) / weekSlots;
    if (perSlot) for (let d = d0; d <= d1; d++) people.forEach((_, w) => add(w, d, 'overhead', perSlot * worked(w, d)));
    const today = cal.isoOfDay(d0), last = cal.isoOfDay(d1);
    for (const e of state.external ?? []) {
      const to = !e.to ? last : e.to < today ? today : e.to, b = Math.min(d1, cal.dayIndex(to));
      for (let d = d0; d <= b; d++) add(e.who, d, 'other', e.hours / (b - d0 + 1));
    }
    const weekdays = new Map(), daysIn = iso => {
      const k = iso.slice(0, 7);
      if (!weekdays.has(k)) { const [y, m] = k.split('-').map(Number); weekdays.set(k, cal.dayIndex(new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)) - cal.dayIndex(k + '-01', true) + 1); }
      return weekdays.get(k);
    };
    projects.forEach((proj, p) => {
      const load = monthlyLoad(settings, state.loadHistory, p);
      if (!load?.hours) return;
      for (let d = d0; d <= d1; d++) add([proj.lead, proj.back].find(w => active(w) && worked(w, d)), d, 'support', load.hours / daysIn(cal.isoOfDay(d)));
    });
    return [...rows.values()].sort((a, b) => a.week - b.week || a.who - b.who);
  }
```
Add `reserve: reserveOf` to the returned object.

Check: `capacity.js` must not import `model.js` (it doesn't today), so there is no import cycle.

**Step 4:** `npx vitest run` → all pass.

---

### Task 5: Place reserved slots; queued tasks pause over them

**Files:**
- Modify: `src/shared/model.js` schedule()
- Test: `test/relay.test.js` (inside `describe('reserved time')`)

**Step 1: Write the failing tests**

```js
  const held = (plan, w, from, to) => [...plan.reserved[w]].filter(s => s >= from && s < to).sort((a, b) => a - b);

  it('places reserved time as whole slots, Fridays first, carrying part of a slot to the next week', () => {
    const { M, state } = setup({ overheadHours: 10 });
    const plan = M.schedule(state);
    expect(held(plan, 0, 0, 10)).toEqual([8, 9]);       // 8 h, 2 h carried
    expect(held(plan, 0, 10, 20)).toEqual([17, 18, 19]); // 12 h: Friday, then Thursday afternoon
  });

  it('plans queued work around reserved time instead of pushing it out', () => {
    const { M, state } = setup({ overheadHours: 8 }, { tasks: [task('big', 10)] });
    const plan = M.schedule(state), x = plan.get('big');
    expect(x.at).toHaveLength(10);
    expect(x.at.some(s => plan.reserved[x.who].has(s))).toBe(false);
    expect(x.end).toBeLessThan(2 * M.weekSlots); // finishes in week 1, not months later
  });

  it('reports a week with more reserved time than free time', () => {
    const { M, state } = setup({ overheadHours: 40 }, { external: [{ key: 'OPS-1', who: 0, hours: 8, to: '2026-12-04' }] });
    expect(M.schedule(state).overflow).toContainEqual({ who: 0, week: 0, hours: 8 });
  });

  it('uses reserved hours sent by the server when the Jira work behind them is hidden', () => {
    const { M, state } = setup({}, { reserve: [{ who: 1, week: 0, hours: 8 }] });
    expect(held(M.schedule(state), 1, 0, 10)).toEqual([8, 9]);
  });
```

**Step 2:** `npx vitest run -t "reserved time"` → FAIL.

**Step 3: Implement** in `schedule()`, after the `for (const fixed of state.fixed)` loop:

```js
    // Reserved time: whole slots per week, Fridays first, then back through the week; part of a slot carries to the next week.
    // Started and fixed work is already in place; queued tasks pause over these slots.
    const held = people.map(() => new Set()), overflow = [], carry = people.map(() => 0);
    for (const r of state.reserve ?? reserveOf(state)) {
      const w = r.who;
      if (!held[w]) continue;
      const total = r.hours + carry[w];
      let n = Math.floor(total / slotH + 1e-9);
      carry[w] = Math.max(0, total - n * slotH);
      for (let s = (r.week + 1) * weekSlots - 1; s >= r.week * weekSlots && n > 0; s--) if (s >= now && !off(w, s) && !occupied[w].has(s)) { held[w].add(s); n--; }
      if (n) overflow.push({ who: w, week: r.week, hours: n * slotH });
    }
    const skip = (w, t) => s => held[w].has(s) || (production(t) && friday(s));
```
In the queued loop use `skip(w, t)` instead of `fridays(t)` in both `take` calls.
Before `return slots;`:
```js
    slots.reserved = held; // per person: Set of reserved slots, for the calendar and capacity
    slots.overflow = overflow;
```

**Step 4:** `npx vitest run` → expect the new tests to pass. The demo now reserves its other Jira work and monthly loads,
so demo-based tests with exact dates may change: for each failure, check that the new date follows from reserved time,
then update the expectation (don't weaken the assertion).

---

### Task 6: Send PMs and members reserved hours only

**Files:**
- Modify: `src/service.js:202-208` (redact)
- Test: `test/relay.test.js:828-848` (extend the other-Jira-work test)

**Step 1: Extend the test** after its last line:

```js
    const pm = (await svc.handle('getWorkspace', ctx('pia'), {})).state, member = (await svc.handle('getWorkspace', ctx('ana'), {})).state;
    expect(pm.reserve.length).toBeGreaterThan(0);
    expect(pm.reserve.every(r => r.parts === undefined)).toBe(true);           // hours only
    expect(member.reserve.filter(r => r.who === 0).every(r => r.parts)).toBe(true); // her own breakdown
    expect((await svc.handle('getWorkspace', ctx('max'), {})).state.reserve).toBeUndefined(); // the manager's browser works it out
```
(Check in the fixture at `:255-262` that `ana` is person 0 and a member; adjust the index if not.)

**Step 2:** `npx vitest run -t "other Jira projects"` → FAIL.

**Step 3: Implement** in `redact()`, just before the `if (me.access !== 'team') { s.changes = []; s.external = [] …` line:

```js
    // Everyone's plan needs the reserved hours; which Jira work is behind them stays with the team manager and the person.
    if (me.access !== 'team') s.reserve = model.reserve(state).map(r => (me.access === 'member' && r.who === me.person ? r : { who: r.who, week: r.week, hours: r.hours }));
```

**Step 4:** `npx vitest run` → all pass.

---

### Task 7: Capacity — reserved kind, Overhead column, overflow insight

**Files:**
- Modify: `src/shared/capacity.js` (slotKinds, capacity)
- Modify: `src/shared/model.js:19-23` (slotCounts)
- Test: `test/relay.test.js` (inside `describe('reserved time')`)

**Step 1: Write the failing tests**

```js
  it('shows reserved slots as their own kind, and the PM sees the backup\'s real free time', () => {
    // Lead away all of week 1; the backup has 16 h of other Jira work that week.
    // 16 h over 10 weekdays = 8 h a week: two 4 h slots on Friday 11 Dec (slots 18, 19).
    const { M, state } = setup({}, { leave: [{ who: 0, start: 10, len: 10 }], external: [{ key: 'OPS-1', who: 1, hours: 16, to: '2026-12-11' }] });
    const plan = M.schedule(state), kinds = slotKinds(M, state, plan, 1, 10, 10);
    expect(kinds.slice(8)).toEqual(['reserved', 'reserved']);
    expect(kinds.filter(k => k === 'free')).toHaveLength(8);
  });

  it('counts overhead on the Capacity page and warns about overfull weeks', () => {
    const { M, state } = setup({ overheadHours: 40 }, { external: [{ key: 'OPS-1', who: 0, hours: 8, to: '2026-12-04' }] });
    const c = capacity(M, state, M.schedule(state), '2026-11-30', 2);
    expect(c.rows[0].months[0].overhead).toBeGreaterThan(0);
    expect(c.insights.some(i => /more other work than time/.test(i.text))).toBe(true);
  });
```
**Step 2:** `npx vitest run -t "reserved time"` → FAIL.

**Step 3: Implement**

`slotKinds`, after the tasks loop and before time off:
```js
  for (const s of plan.reserved?.[person] ?? []) if (s >= start && s < end) slots[s - start] = 'reserved';
```
Update its doc comment to list `'reserved'`.

`slotCounts` (model.js): add `'reserved'` to `soFar`'s kinds (it is working time).

`capacity()`:
- `zero()` adds `overhead: 0`; `used = c => c.planned + c.private + c.other + c.support + c.overhead`.
- in the slot loop: `const perSlot = (g.overheadHours ?? 0) / M.weekSlots;` (before the rows), and after the absence check
  add `if (kind !== 'off' && kind !== 'away') c.overhead += perSlot;`
- `totals.demand` adds `+ r.months[k].overhead`.
- insights: append
```js
  ...(plan.overflow ?? []).slice(0, 5).map(o => ({ tone: 'warn', text: M.who(o.who).name + ' has ' + o.hours + 'h more other work than time in the week of ' + M.fmt(o.week * M.weekSlots) + '.' })),
```
(`capacity()` already receives `plan`.)

**Step 4:** `npx vitest run` → all pass.

---

### Task 8: Planner UI — reserved blocks, Production checkbox, Overhead column

**Files:**
- Modify: `static/planner/main.js` (board ~`:251`, legend `:258`, managerHome legend `:770`, add-task form `:451`, capacity table `:897`, CSV `:914`)
- Modify: `static/common/style.css:232-242`

No unit tests (UI). Verify in `npm run dev`.

**Step 1: Board** — after the private-time loop in board():
```js
    // Reserved time (overhead, other Jira work, support): nobody plans inside it; the PM sees only that it is busy.
    const parts = new Map((state.reserve ?? M.reserve(state)).filter(r => r.who === w && r.parts).map(r => [r.week, r.parts]));
    const reserved = [...(plan.reserved?.[w] ?? [])].sort((a, b) => a - b);
    const partsText = p => [['Overhead', p.overhead], ['Other Jira work', p.other], ['Support', p.support]].filter(([, x]) => x >= 0.05).map(([l, x]) => l + ' ' + Math.round(x * 10) / 10 + 'h').join(' · ');
    for (let i = 0; i < reserved.length; i++) {
      let j = i; while (j + 1 < reserved.length && reserved[j + 1] === reserved[j] + 1) j++;
      const p = parts.get(Math.floor(reserved[i] / M.weekSlots));
      add(reserved[i], reserved[j] + 1, plain('reserved', 'Reserved', pmMode || !p ? 'Busy' : partsText(p) + ' this week'));
      i = j;
    }
```
Legend: add `key('reserved', 'Reserved')` after the private key. managerHome `legend` object: add `reserved: 'Reserved'`.

**Step 2: Add-task form** — after the Buffer hours input in the fields string:
```js
 + (settings.factors.some(f => f.noFriday) ? '<label class="field full"><span><input type="checkbox" name="production"' + (v.production ? ' checked' : '') + '> Production work: never planned on a Friday</span></label>' : '')
```

**Step 3: Capacity table** — header gets `'Overhead'` after `'Monthly loads'`, row gets `h1(x.overhead)` after `h1(x.support)`.
CSV header gets `'Overhead h'` after `'Monthly loads h'`, row gets `r1(x.overhead)` after `r1(x.support)`.

**Step 4: CSS** in `style.css`:
```css
.block.reserved{background:#eef1ee;border-left-color:#b8c4bd;color:#5d6b64}
.load-cell.reserved{background:#eef1ee;color:#5d6b64}
```

**Step 5: Verify** `npm run dev` → `/static/planner/`: switch role to PM and team manager; reserved blocks show (demo has
other Jira work and loads), the PM sees "Reserved · Busy", the manager sees the breakdown, Free hours exclude them, a
production-marked task added on Thursday skips Friday. `npx vitest run` → all pass.

---

### Task 9: Settings UI

**Files:**
- Modify: `static/settings/main.js:114-118` (capacity panel), `:134-136` (factor table), `:366` (new factor default)

**Step 1:** capacity panel, after Target utilization:
```js
    field('Overhead (hours per week)', num('general.overheadHours', g.overheadHours ?? 0, 'min="0" max="' + 5 * g.workdayHours + '" step="1"'), 'Meetings and other time nobody plans. Kept free every week as Reserved time, Fridays first, with each person\'s other Jira work and monthly loads.') +
```
**Step 2:** factor table: header `'No Fridays'` last; cell `bool('factors.' + i + '.noFriday', f.noFriday, 'Production')`.
Hint text after the table: add "Tick *No Fridays* for production work: it is never planned on a Friday."
**Step 3:** new factor default gets `noFriday: false`.
**Step 4:** `npm run dev` → `/static/settings/`: change both, save, reload, values stay. `npx vitest run` → all pass.

---

### Task 10: Docs and build

**Files:**
- Modify: `apps/teams/README.md` (Capacity paragraph, Known limits)

**Step 1:** README, after the Capacity paragraph:
> Reserved time: each person's overhead (setting, hours per week), other Jira work and monthly loads are kept free on the
> calendar as whole slots, Fridays first, from today for 26 weeks. Queued work pauses over it. PMs and members get only the
> hours. Factors marked *No Fridays* (production) are never planned on a Friday.

Known limits: "Support loads go to the lead, or the backup on the lead's days off; the Capacity page gives them to the lead up
to the target, then the backup, so the two can differ in a busy month. PM and member previews use the reserved hours from
their last load."

**Step 2:** `npm run build` → succeeds. `npx vitest run` → all pass. Report the final test count.

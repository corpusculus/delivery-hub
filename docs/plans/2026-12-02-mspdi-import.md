# MS Project import Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** MS Project XML import that assigns the Jira project's people, keeps every detail of the file, saves thousands of tasks without timeouts or duplicates, and lets the user edit many tasks at once.

**Architecture:** See `2026-12-02-mspdi-import-design.md`. The parser emits placeholders (`file:<name>`); the planner maps them to project people before importing.
Save sends assignee/description with creates, marks each new issue with its temporary id, and recovers issues created by a timed-out call.
Bulk edit is a pure command builder plus one dialog.

**Tech Stack:** Forge (Node 22), vanilla JS planner, DHTMLX Gantt 10, vitest + jsdom. All paths below are under `apps/projects/`. Run tests with `npx vitest run` there.

---

### Task 1: Jira client — assignable users, assignee and description on create
- Modify `src/index.js`: `assignableUsers(projectId)` → GET `/rest/api/3/user/assignable/search?project={id}&startAt=&maxResults=1000`, paged until a short page, max 5,000; returns `[{ accountId, displayName, active }]`.
- Modify `src/fake-jira.js`: `assignableUsers` returns `DEMO_USERS`; `createIssues` keeps `fields.assignee` and `fields.description`, and rejects an assignee not in `DEMO_USERS` with an element error on `assignee`; `editIssue` already merges fields; search: support `reporter = currentUser()` by ignoring it (filtering happens in the service).

### Task 2: Parser — placeholders, primary by units, description
- Modify `src/io/mspdi.js` `parseMspdi(xml)`:
  - person assignments → `{ resource: 'file:' + name, units, role }`, sorted by units descending; first = `primary`, rest `contributor`. Return `people: [names]`.
  - `ExtendedAttributes` at the root map `FieldID` → `Alias || FieldName`. Task `ExtendedAttribute` values become `Name: value` lines.
  - `task.description` = Notes + "From Microsoft Project:" lines (custom fields, people with units, work, actual work, actual cost, cost).
  - `skipped` no longer lists notes, custom fields, actuals, unmatched people, resource rates (they are kept in the description).
- Test `test/io.test.js`: update the people test (placeholders, primary = most units), new test for description content and custom field names.

### Task 3: Outline carries the description
- Modify `src/io/outline.js`: `importCommand` and the add branch of `updateCommand` copy `description`. `fieldPatch` drops the `unmatched` note (no longer set).
- New export helper `mapPeople(parsed, map)` in `src/io/outline.js`: replaces `file:<name>` ids by `map[name]` (null = keep), merges duplicates, keeps roles.
- Test: mapping replaces, keeps unmatched, merges two names mapped to one person.

### Task 4: Save mapping — assignee and description
- Modify `src/jira-map.js`:
  - `toPlan`: `jira.assignee` = assignee accountId (or null).
  - `primaryOf(assignments)` = resource of the `primary` role, else first.
  - `changes(loaded, plan, result, { accountOf })`: create items get `assignee` (accountOf(primary) or omitted) and `description` (≤ 30,000 chars);
    update items get `assignee` (account or null) only when `primaryOf(task.assignments) !== primaryOf(task.saved?.assignments)`.
- Test `test/service.test.js`: create carries assignee+description; update sends assignee only when the primary changed.

### Task 5: Service — people, createIssues, findCreated, mapping storage
- Modify `src/save.js`: `CHUNK.create = 10`.
- Modify `src/service.js`:
  - `getPlan` adds `people` (active assignable users `{ accountId, name }`) and `importPeople` (stored map per project).
  - `saveImportPeople(ctx, { map })`: save right needed, ≤ 500 names, values accountId-like strings or null.
  - `createIssues`: validate `assignee` (`/^[\w:-]{1,128}$/`) and `description` (string ≤ 30,000); set `fields.assignee`, `fields.description = adfOf(...)`, `properties: [{ key: PROPERTY, value: { v: 1, tmp } }]`.
    Elements refused because of the assignee are retried once without it; returned as `warnings`.
  - `updateIssues`: `fields.assignee = item.assignee ? { accountId } : null` when `'assignee' in item`.
  - `findCreated(ctx)`: JQL `project = X AND reporter = currentUser() AND created >= -180m`, property `pmplanner`, up to 2,000 issues → `{ found: [{ tmp, id, key }] }` for those with a string `tmp`.
- Tests: create with assignee/description/tmp; assignee fallback; findCreated; saveImportPeople round trip.

### Task 6: Save loop recovery
- Modify `src/save.js` `saveAll`: before the create loop (when there are creates) call `findCreated`, rename matching tasks (as created), recompute `changes`.
  After a failed create chunk: wait (2 s, then 5 s), call `findCreated`, take the chunk's matches as created; the rest are failed. Collect `warnings`.
  Accept `accountOf` and pass it to `changes`. Return `created` (count) and `planned` (new tasks at start).
- Tests: a create call that creates then throws → recovered, no duplicates; a second save after a lost chunk creates nothing twice.

### Task 7: Bulk edit commands
- Create `src/bulk.js` `bulkCommand(plan, ids, edit)`; `edit` = `{ add: { resource, units }, replace: { from, to, all }, remove, duration, snet, mode, progress, parent }`.
  People changes go through `effortPatch`; replace with `all` touches every task; parent moves keep order at the end; summaries skip duration/mode/progress/people.
- Test `test/bulk.test.js`.

### Task 8: Planner UI
- `static/planner/gantt.js`: `multiselect` plugin; `selectedAll()`.
- `static/planner/main.js`:
  - `S.people`, `people()` = directory + project people not in it; `resName` handles `file:` placeholders ("Name (not matched)") and project people.
  - Match people dialog before both XML import paths; saves the mapping (`saveImportPeople`).
  - `saveAll` gets `accountOf`; end toast/dialog says "N of M new tasks created", lists warnings.
  - "Edit selected…" toolbar button + dialog → `bulkCommand`.
  - Export (`toMspdi`) and drawer Assign list use `people()`.
- `static/planner/index.html`: the button.

### Task 9: Docs and checks
- `README.md` (import, people, bulk edit, limits), `ADMIN.md` (assignee needs *Assign issues*; users need *Browse users*).
- `npx vitest run`, `npm run build`.
- Commit per task.

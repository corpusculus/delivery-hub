# MS Project import: project people, nothing lost, large imports, bulk edit

App: `apps/projects` (Delivery Hub Projects). Branch: `mspdi-import`, merged by hand on a machine that cannot push.

## Problems

1. Imported people are matched by name to the site-wide resource directory, not to the people of the Jira project. Unmatched names are dropped.
   Jira's **Assignee** is never set by the app.
2. Notes, custom fields (ExtendedAttribute), actual work/cost and MS Project costs are dropped ("Not imported").
3. Saving a big import creates 50 issues per resolver call. A call that runs past Forge's ~25 s limit fails in the browser while Jira
   still creates the issues, so the next Save creates them again (duplicates) and the user cannot tell what was imported.
4. A task in MS Project can have several people; a Jira issue has one assignee.
5. No way to change many tasks at once.

## Decisions

### People come from the Jira project
- Backend reads the project's **assignable users** (`/rest/api/3/user/assignable/search?project=`, paged) in `getPlan` → `people: [{ accountId, name }]`.
- `parseMspdi` no longer matches names. Each person in the file becomes a placeholder resource id `file:<name>`.
- Before the import dialog, a **Match people** dialog lists each file name with a select of project people, prefilled from
  (1) this project's saved mapping, (2) exact name match (case-insensitive). "Leave unmatched" keeps the placeholder.
  The mapping is saved per project (Forge storage) so the next import is prefilled. Works for both new imports and update-from-file.
- Placeholders show as "Developer 1 (not matched)" and can be replaced later with bulk edit's **Replace person**.
- The planner's people list (drawer "Assign", names) = resource directory + project people not in it. A project person not in the
  directory has no rate and default capacity, as a directory entry without details would.

### Several people on one task
Jira's assignee is the one person responsible (Atlassian's own model; splitting into one subtask per person doubles the issues and breaks
links and dates). So:
- **Primary** = the person with the most units on the task (first on a tie). The others stay in the plan as **contributors** (load and cost count them).
- Jira **Assignee** = the primary, when it is a real account (not a placeholder, not a generic resource).
- All people with their units are listed in the issue description.

### Assignee written by Save
- New issues: `assignee` sent with the create.
- Existing issues: `assignee` sent only when the plan's primary person changed since the last save (compared to the saved property),
  so a reassignment made in Jira is not overwritten by an old plan. Removing the primary unassigns.
- If Jira refuses an assignee (not assignable), the issue is created without it and the save lists a warning.

### Nothing from the file is lost
Each new issue's **Description** = the task's Notes, then a "From Microsoft Project" list: custom fields under their names from the file
(alias or field name), people with units, actual work, cost, actual cost (work is already a plan field). Labor cost from the file's rates goes **only** in the
description; plan cost totals keep using the resource directory's rates (no double counting). Existing issues' descriptions are never overwritten.
The "Not imported" list no longer lists what is now kept.

### Large imports: small batches, no duplicates
- `CHUNK.create` 50 → 10 (each create now also carries assignee and description).
- Each created issue gets the property `pmplanner = { v: 1, tmp: <temporary task id> }` at creation (temporary ids are unique per import).
- New resolver `findCreated`: issues in this project reported by the current user in the last 3 hours whose property has a `tmp`.
- `saveAll` calls it **before** creating (picks up issues a timed-out earlier save created) and again after a failed create chunk
  (with a short wait). Matched tasks are renamed to their issue ids instead of being created again. So Save can always be pressed again safely.
- The end dialog says how many of the new tasks reached Jira; failures stay pending and the next Save does only those.

### Bulk edit
- Grid multi-select, our own (DHTMLX's `multiselect` is in the paid edition only): Ctrl/Cmd-click, Shift-click, rows marked `picked`. `chart.selected()` stays the focused row; `chart.selectedAll()` added.
- Toolbar **Edit selected…** dialog; only filled fields are applied, as one undoable batch:
  - People: add a person (units), replace person A with B, remove a person. Replace can apply to the selection or the whole plan.
  - Duration, start no earlier than, mode (auto/manual), % complete.
  - Move under a parent task (or to top level).
- The command builder is a pure function (`src/bulk.js`) with tests; the dialog only collects input.

## Out of scope
- Multi-user custom fields in Jira for contributors; subtasks per person.
- Background (queue) imports; small batches plus recovery cover the timeout.
- Rewriting descriptions of existing issues on update-from-file.

## Merging on the server
The server has uncommitted/unpushed fixes (enabling the project page, assignee matching). Commit them there on their own branch, fetch, merge
`origin/mspdi-import`; where `src/io/mspdi.js` or the import code in `static/planner/main.js` clash, take this branch's version.

## Testing
vitest: parser (placeholders, description, custom field names), `changes()` (assignee on create/update rules), `saveAll` (recovery before
and after a failed chunk, no duplicates), service `createIssues` (assignee, description, tmp marker, assignee fallback) and `findCreated`
against fake Jira, `bulk.js` commands.

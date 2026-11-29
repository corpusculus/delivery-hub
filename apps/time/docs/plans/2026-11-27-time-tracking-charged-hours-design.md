# Time Tracking with charged hours: design

An internal Jira Cloud Forge app. It replaces the free "Time Tracking Fields" app (Terano Apps) for our team. It copies that app's core and adds **charged time** to every worklog: the time we bill the customer, which may differ from the time worked.

The vendor's feature reference (their public docs, saved as text) is kept for comparison only. We don't copy their name, wording or assets.

## Decisions

- **Internal use only.** No licensing, no Marketplace listing, no free-tier logic.
- **Own field type, not an add-on.** Another app can't extend the free app's dialog or read its worklog storage, so we own logging end to end.
- **Several fields per issue.** Admins can create any number of fields (Dev Time, QA Time…).
- **Charged time replaces the Billable flag.** A worklog with charged time 0 is not billable.
- **Remaining follows worked time only.** Charged time never changes the estimate or the remaining.
- **UI Kit everywhere** (`render: native`). The field's view rendering must be UI Kit anyway, and a single UI stack keeps things simple.

## Phase 1: the core

### 1. Time Tracking field type (`jira:customFieldType`, `type: object`)

The field's value (the totals) is stored by Jira:

```json
{
  "originalEstimateSeconds": 28800,
  "timeSpentSeconds": 7200,
  "remainingEstimateSeconds": 21600,
  "chargedSeconds": 5400,
  "text": "est 1d · spent 2h · rem 6h · charged 1h 30m"
}
```

- Every number in the schema gets a `searchAlias`, so JQL accepts `"Dev Time.TimeSpentSeconds" > 0`, `"Dev Time.ChargedSeconds" > 3600`, and the same for `OriginalEstimateSeconds` and `RemainingEstimateSeconds`.
- A `formatter` expression produces the text shown in the issue navigator and list view.
- `contextConfig` stores the field's settings: `{ hoursPerDay: 8, daysPerWeek: 5 }`.
- **View** (issue view): a progress bar showing spent vs remaining, the overrun in orange, and the charged total.
- **Edit**:
  - On the create screen: a single Original estimate input, submitted with `view.submit`, which also sets remaining to the same value.
  - On the issue view: a modal with
    1. editing of the estimate and remaining (`view.submit`, which needs Edit issues),
    2. **Log work** (time spent, charged time pre-filled with time spent, date started, comment, optional new remaining). This goes through a resolver.

### 2. Worklogs (Forge custom entity store)

Entity `worklog`:

```
issueId, fieldId, authorAccountId, startedAt (ISO), timeSpentSeconds, chargedSeconds, comment, createdAt
```

Indexes:
- `by-issue-field`: partition `[issueId, fieldId]`
- `by-author-started`: partition `[authorAccountId]`, range `startedAt` (used by the phase 2 timesheet)

### 3. Work log tab (`jira:issueActivity`)

- One section per field, each listing date, author, worked, charged and comment.
- Authors can edit or delete their own worklogs.
- **Export CSV** is built in the browser (Blob download). The file is UTF-8 with a BOM and uses `;` as the separator. Columns: Issue Key, Field, User, Account ID, Started (UTC), Worked (h), Charged (h), Comment. Cells starting with `= + - @` get an apostrophe in front so a spreadsheet doesn't run them as formulas.

### Write path (resolver, used by every worklog change)

1. Check the user's permissions with `asUser` → `GET /rest/api/3/mypermissions?issueId=…`:
   - logging work needs `WORK_ON_ISSUES`,
   - editing or deleting needs `EDIT_OWN_WORKLOGS` or `DELETE_OWN_WORKLOGS`, and the user must be the author.
2. Write the worklog entity.
3. **Recompute the totals** (spent, charged) from all of the field's worklogs on that issue. Totals are always recomputed, never incremented, so two people saving at the same time can't leave a wrong sum.
4. Remaining: the value the user typed, or `max(0, remaining − Δspent)`.
5. Write the field value with `asApp` → `PUT /rest/api/3/app/field/{fieldId}/value`.

Errors: validation (duration format, values ≥ 0) runs both in the UI and in the resolver. If step 5 fails, the resolver returns the error and the UI keeps the dialog open. Because the totals are recomputed, the next successful save fixes them.

### Duration parsing (shared module)

`parseDuration("1d 3h 30m", {hoursPerDay, daysPerWeek}) → seconds`, and `formatDuration(seconds, cfg) → "1d 3h 30m"`.
- Supports `w d h m` and decimals.
- A plain number means minutes.
- Results are rounded to whole minutes.
- Unit tests cover this module.

## Phase 2

4. **Weekly timesheet** (`jira:globalPage`): the user's own worklogs in an issue × day grid (Mon–Sun), with columns for Worked, Charged and Total. Logging from the grid uses the same resolver. Data comes from the `by-author-started` index.
5. **Gadget** (`jira:dashboardGadget`): time per user over a date range for one field, worked vs charged, with CSV export.

## Not building (each can be added later without changing the above)

The Duration field type, sync to Jira's native time tracking and bucket sets, the "require time logged" workflow validator, the timer, and the Budget burn, Field distribution and Cross-project gadgets.

## Known risks, to verify in phase 1

- After the resolver writes the value with `asApp`, does the issue view refresh the field, or does it need `view.refresh` or a reload?
- Users who can edit the issue can set the field's totals directly through the REST API, because the stored totals are not checked against the worklogs.
  `shortcut: totals trusted on direct REST edits, add a Jira-expression validation or a recompute trigger if it matters.`
- Size limits of custom entity queries for the CSV export. Use pagination with cursors.

## Testing

- Unit tests: duration parse and format, and the totals computation (pure functions).
- Manual test on the dev site: create a field, log, edit and delete worklogs, check JQL with `ChargedSeconds`, export the CSV.

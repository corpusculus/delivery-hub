# Delivery Hub Projects — for Jira admins

## Permissions the app asks for

- `read:jira-work`, `write:jira-work`: read the project's issues; write Start date, Due date, summary, the `pmplanner` issue property and issue links when a user saves a plan.
- `write:project.property:jira`: enable or hide the Project plan tab by writing the project's `pmplanner-page` property.
- `read:jira-user`: show assignees and the people who can be assigned issues in the project.
- `storage:app`: the project calendar, settings and baselines, kept in Forge storage (no data leaves Atlassian).

All Jira calls run as the signed-in user: people only see issues they can browse and only change issues they can edit.
After deploying a version that adds a scope, a Jira site admin must upgrade the installed app and approve its updated permissions.

## Before the first save

- **Start date** and **Due date** must be on the edit screen of the issue types in the plan. Otherwise Jira refuses the save
  for those issues ("cannot be set… not on the appropriate screen") and the planner lists them.
- Users need *Edit issues* and *Link issues* in the project; *Create issues* to add tasks or import plans.
  Setting assignees needs *Assign issues*, and the people chosen need *Assignable user*. The *Match people* step lists the project's
  assignable users, which needs *Browse users and groups* (global permission).
- The app appears only in projects of a portfolio or program (portfolio page → Directory & access → Portfolio structure). Saving the
  portfolio writes, as the app, the project properties `pmplanner-available` and `pmplanner-page` of the projects added or removed: the
  settings page, issue panel and issue action show where either is on, the **Project plan** tab where `pmplanner-page` is on.
  A project admin can hide the tab again with *Show the Project plan tab* in **Project settings → Apps → Delivery Hub Projects**.
- Project admins choose the calendar, the scope JQL, the dependency link type and the Start date field in
  **Project settings → Apps → Delivery Hub Projects**.
- RAID items and change requests are created as issues of type Risk / Change request when the project has them, otherwise as the
  project's task type, with a `raid-…` or `change-request` label. Users need *Create issues* for that.
- Jira admins choose resource managers, finance viewers and portfolio managers on the Delivery Hub Projects → Directory & access.
- They can also name **app managers** there (Jira account ids, or Jira group names): in this app these have a Jira admin's rights,
  including editing the access lists, and count as admins of every project's planner settings. An empty list changes nothing.
  Jira only shows **Project settings → Apps** to project admins, so an app manager who is not one cannot open that page; when
  an app manager saves a project's settings without being its project admin, the app writes the `pmplanner-page` property itself.
- The dashboard gadget and portfolio read projects as the viewer; projects they cannot browse are left out.
- The app adds two read-only custom fields, *Schedule status* and *Total slack (days)*. Add them to screens or filters as you like;
  only the app writes them (when someone saves a plan, or during background sync).
- Background sync is off by default. A project admin turns it on in the planner settings; it then runs hourly as the app
  (the app needs permission to edit the project's issues) and records each run in the plan's change history.
- Saves by project admins don't send notification emails; other users' saves notify watchers as normal Jira edits do.

## Imports from TFS and charged hours

For tools Jira cannot reach. Both kinds of data name Jira issues by key (`KAN-12`):

- **TFS work items** set the progress of the issue they name. The progress comes from the work item's own progress if given,
  otherwise 100% when it is Done/Closed/Resolved, otherwise from completed and remaining work, otherwise 0% when it is New.
  Several work items on one issue are averaged. Only issues that are already in a saved plan are updated, and open planners on that
  project must reload before they can save again.
- **Charged hours** become Jira worklogs on the issue. Jira Cloud only logs time as the caller, so the worklogs show the app as
  the author, with the person's name in the comment. The person (a resource directory name or id, a Jira account id, name or email)
  is kept with the worklog, so the planner's actual cost uses their rate. Sending the same rows again changes nothing: rows are
  matched by `ref`, or by person and day when there is no `ref` (then all rows of that person, day and issue add up to one worklog).
  Rows deleted in the charging tool are not removed from Jira.

There are two ways in, with the same data:

1. **Upload** in the planner: Import / Export → *TFS work items / charged hours*, a JSON file or a CSV. Project admins only;
   only issues of that project are touched. CSV columns for hours: `Issue, Person, Date, Hours, Ref, Note`
   (date as YYYY-MM-DD); for work items: `Issue, State, Progress, Completed, Remaining`.
2. **Web trigger** for a script, e.g. [tools/planner-import.ps1](tools/planner-import.ps1) on a machine that can reach TFS:

   ```
   POST <web trigger URL>
   Authorization: Bearer <PM_IMPORT_TOKEN>
   { "source": "TFS",
     "workItems": [{ "issue": "KAN-12", "id": "4711", "state": "Active", "completed": 6, "remaining": 2 }],
     "hours": [{ "issue": "KAN-12", "person": "ana@example.com", "date": "2026-11-20", "hours": 7.5, "ref": "TT-99812" }] }
   ```

   The answer is a fixed message (imported, refused, wrong token...), so the app stays eligible for *Runs on Atlassian*;
   the counts and the reason a request was refused are in the app log: `forge logs -e production`.
   At most 50 issues (all work items of one issue in the same request, counted once; at most 1,000 work items) or rows of hours per request. The web trigger reaches every project the app can see, so keep the URL and token secret.
   Set it up once per environment:

   ```
   forge variables set --encrypt -e production PM_IMPORT_TOKEN <long random value>
   forge deploy -e production
   forge webtrigger create -f pm-planner-import -s <site>.atlassian.net -p Jira -e production
   ```

   Without the variable the web trigger refuses every request. The app needs *Work on issues* and *Edit issues* in the projects
   (Jira grants apps this through the *atlassian-addons-project-access* role).

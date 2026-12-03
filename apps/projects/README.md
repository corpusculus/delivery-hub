# Delivery Hub Projects for Jira

Microsoft Project–style planning inside Jira Cloud (Atlassian Forge app). The plan lives on the Jira issues.

- **Project plan** (project tab): one project's WBS grid and Gantt, network diagram, resources, costs, risks and gates, reports, history and approvals.
  The header's **Portfolio** button opens the portfolio; project keys there open their plan.
- **Portfolio** (Apps menu → Delivery Hub Projects): health of every project, timeline and milestones, people across projects, capacity vs demand,
  prioritization, objectives (OKRs), portfolio scenarios, resource directory and access.
- **Dashboard gadget**: one project's health, finish, progress, milestones and risks.
- **Issue panel and issue action** ("Plan in Delivery Hub Projects"): the issue's place in the plan, add an excluded issue back, open the Gantt.
- **JQL fields** set on every saved issue: *Schedule status* (Critical, Late, On track, Done) and *Total slack (days)*, e.g. `"Schedule status" = Critical`.
- **Background sync** (opt-in per project): Jira issue and link events mark a plan; an hourly job republishes its dates as the app.

## See it locally

```sh
npm install
npm run dev        # /static/planner/  /static/portfolio/  /static/settings/  /static/gadget/?project=10001
npm test
```

Local mode runs the real backend in the browser against an in-memory Jira (localStorage) holding two fictional projects
(ADMS Delivery, SCADA Upgrade) with people, worklogs, RAID items, a cross-project dependency, people shared between the two
(SCADA Upgrade's load and an approved booking show in the ADMS resource view) and a portfolio.
To start over: clear the site's localStorage.

## Put it in Jira

For a Jira admin installing it on their own site. You need a site admin account on the Jira site, Node.js 22 or later,
and the Forge CLI (`npm install -g @forge/cli`). Then:

```sh
git clone https://github.com/corpusculus/delivery-hub.git && cd delivery-hub/apps/projects
npm install
npm run setup -- --site acme.atlassian.net
```

The script logs you in to Atlassian (with an [API token](https://id.atlassian.com/manage-profile/security/api-tokens)),
registers your own copy of the app (you accept the Forge terms; this rewrites `app.id` in `manifest.yml`), builds, deploys to
the production environment and installs it on your site, asking you to confirm the permissions. Add `--import` to turn on the
web trigger for TFS work items and charged hours; its URL and token land in `.import-secret-production.txt`, which git ignores.

To update: `git pull`, then the same `npm run setup` command again. It skips what is already done and upgrades the installation.
Keep your own `app.id` line in `manifest.yml` if a pull touches it. `--env development` or `--env staging` installs a test copy.

After installing, portfolio managers can choose **Apps → Delivery Hub Projects → Enable project plan**.
A Jira project admin can also turn the tab on under **Project settings → Apps → Delivery Hub Projects**.
Adding a project to a portfolio or program enables its plan and includes it in portfolio reporting.

When Teams and Projects use the same Jira Date picker field, **Team dates** shows open proposals. Review a proposal to see its
schedule impact, then stage it and choose **Save to Jira** or **Submit for approval**. **Refresh proposals** keeps edits in progress.

See [ADMIN.md](ADMIN.md) for what the app needs from Jira.

## Where the plan is stored

| What | Where |
|---|---|
| Tasks | Jira issues of the project (optionally narrowed by JQL) |
| Planned start / finish | Jira **Start date** and **Due date** |
| Dependencies | Jira issue links of one type (default *Blocks*: predecessor *blocks* successor) |
| Duration, mode, dependency type and lag, WBS parent/order, deadline, progress | Issue property `pmplanner` (hidden, per issue) |
| Calendar, holidays, scope, field mapping | Forge storage, per project |
| Assignments (people, units, primary/backup/contributor, billable), task type, work, constraints, splits, costs, budget, priority, estimate range, stage gate | Issue property `pmplanner` |
| Risks, assumptions, issues, dependencies, change requests | Jira issues labelled `raid-risk`, `raid-assumption`, `raid-issue`, `raid-dependency`, `change-request` (details in their `pmplanner` property) |
| People, actual hours, completion dates | Jira users, worklogs, resolution dates |
| Baselines (up to 11, with approval), scenarios and change requests, change history, saved and shared views | Forge storage, per project |
| Resource directory (roles, skills, rates, absences), booking requests, templates, portfolio, objectives, demand | Forge storage, site-wide |
| What each plan's people are planned for (hours per person per day, no task details), read by the other plans | Forge storage, per project |

Every Jira read and write runs as the signed-in user, so Jira's permissions and issue security decide what each person sees and changes.

## How it fits together

| Path | Role |
|---|---|
| `src/scheduler/` | Engine, no dependencies: calendar, CPM schedule (all 8 constraints, finish-date scheduling, splits, absences), commands with undo, `effort` (task types), `resources` (load, leveling, recommendations), `cost` (EVM), `quality` (checks, health, insights), `montecarlo`, `formula`, `recurrence`, `network` |
| `src/org.js` | Site-wide data: directory, bookings, templates, portfolio, access roles |
| `src/jira-map.js` | Jira issues ⇄ plan, and what a save must write |
| `src/service.js` | Backend: settings, revision guard, chunked Jira writes, baselines |
| `src/index.js` | Forge resolver and Jira REST client |
| `src/io/` | MS Project XML (MSPDI), CSV, JSON backup |
| `src/fake-jira.js`, `src/demo.js` | In-memory Jira and demo project for `npm run dev` and tests |
| `static/planner/` | Planner page: DHTMLX Gantt (MIT) for drawing, `save.js` for the chunked save |
| `static/settings/` | Project settings page |
| `static/portfolio/`, `static/gadget/` | Portfolio page, dashboard gadget |
| `static/common/charts.js` | SVG charts (validated palette, hover titles, table view) |

## Scheduling rules

- Durations and lags are working time on the project calendar (weekday hours and holidays); 1 day = the configured hours per day.
- Automatic tasks start as early as their links, the project start and their "start no earlier than" date allow. Dragging an automatic task sets that date (as in MS Project).
- Manual tasks keep their start date; a link they break is shown as a warning.
- Deadlines never move tasks; they reduce slack and warn when missed. Overdue = planned to finish before today and not done in Jira.
- Summary tasks take their dates from their subtasks. Links to or from summary tasks are not allowed.
- A dependency loop coming from Jira is reported and its closing link ignored; the planner refuses to create one.

## Who can do what

| Right | Who |
|---|---|
| See and edit a plan | Anyone who can browse/edit the project's issues in Jira (all calls run as the user) |
| Project settings, approve baselines, gates and change requests, share views, save templates | Project admins |
| Require approval for plan changes | Project setting: other users' saves become change requests |
| Request a booking (a share of someone's time), withdraw your own | Anyone who can open a plan |
| Resource directory, approve or reject bookings (with a warning when the person is already taken elsewhere) | Resource managers (and Jira admins) |
| See rates and costs | A Jira project's admins, in that project's plan (rates of the people planned in it only); finance viewers and resource managers everywhere |
| Edit the portfolio | Portfolio managers |

Jira admins and app managers set these roles on the portfolio page (Directory & access → Access): people by name, or Jira groups.

## Known limits

- Every task is a Jira issue. Removing a task in the planner excludes the issue from the plan; it does not delete it.
- Fast entry: **＋ Task** (or Insert) adds a task below the selected one with its name ready to type. Enter saves it and opens the next new task,
  Tab moves to the next cell (name → duration…), Esc stops and drops an empty new row. Click a cell to edit it; double-click a row or bar for its details.
- Grid: copy a task (with its subtasks and links) with Ctrl/Cmd+C and paste it below another task, or paste rows from Excel
  (a header row like the export's, or name / duration / start columns). Drag rows to reorder or re-parent them.
- Edits stay in the browser until **Save**. Save writes only the changed issues, in chunks, and lists anything Jira refused. Undo history is cleared after a save.
- **MS Project XML import**: a *Match people* step pairs each name in the file with a person of the Jira project (prefilled from the
  project's earlier choices and same names). Unmatched names stay on their tasks as placeholders ("Developer 1 (not matched)").
  The person with the biggest share of a task becomes its Jira **Assignee**; the others stay in the plan as contributors.
  Notes, custom fields (by their names in the file), everyone on the task, actual work, cost and actual cost go into the new issue's description.
- **Importing a file again**: when the plan already has issues, the import asks whether the file *updates existing issues* or *adds new tasks*.
  Updating shows each task with its suggested issue (its key from an export, or the one issue with exactly its name); you confirm or change
  them, type NEW for a task added in MS Project, and blank rows and the tasks under them are skipped. Adding the same file twice as new tasks duplicates its issues.
- **Edit selected…**: Ctrl/Cmd-click rows (Shift-click a range), then change people (add, replace, remove; replace can cover the whole plan),
  duration, start no earlier than, mode, % complete, deadline, priority or the parent task, link them in order, or take them out of the plan, as one undoable edit.
- **Assignee**: a save sets it on new issues, and on existing issues only when the plan's primary person changed since the last save,
  so a reassignment made in Jira is kept. If Jira will not assign someone, the issue is saved without the assignee and the save says so.
- Large saves create 10 issues per call. A call that times out after Jira created its issues is detected (each new issue carries its
  temporary id), so pressing **Save** again never creates duplicates; the save reports how many of the new tasks reached Jira.
- If someone else saved after you loaded, your edits are put on top of their plan when you changed different tasks, and you review and save again.
  When you both changed a task, the save is refused and lists those tasks (export a JSON backup, reload, restore).
- With **Tell people about new dates** on (project settings), a save comments on each issue whose planned dates moved, so Jira emails its watchers.
- Resource calendars are the project calendar minus each person's absences; per-person working weeks are not modelled. Load is per day.
- People are shared between projects. A plan's resource view and leveling give each person only what other projects leave free:
  their planned hours there, or their approved booking there if it is larger. An approved booking for this project sets that
  person's share instead. Other plans count as of their last open, save or background sync; a plan never opened since the
  update counts only its approved bookings. Generic placeholders are not shared.
- Leveling is a deterministic heuristic, not an optimizer. Portfolio leveling proposes delays; each project applies its own.
- Split tasks are scheduled with their pauses but drawn as one bar.
- Portfolio capacity per role assumes 21 working days × 8 h a month per person.
- Import/export: MS Project XML, Excel `.xlsx` (first sheet, plain cells), CSV, JSON. No native `.mpp`; no connectors outside Jira (Tempo, SAP, Teams); no AI.
- With background sync on, the planner owns Start and Due date of planned issues: a date typed directly in Jira is replaced at the next sync.
- Up to 5,000 issues per plan and 40 projects per portfolio load.
- Booking notices are shown inside the app (a count for resource managers, a message to the requester when decided), not sent
  by email: Forge apps can only notify through Jira issues. The person being booked is not told.

# Project Planner for Jira

Microsoft Project–style planning inside a Jira Cloud project (Atlassian Forge app): WBS grid and Gantt chart, dependency-driven
scheduling with critical path, baselines, and MS Project XML / CSV / JSON import and export. The plan lives on the Jira issues.

## See it locally

```sh
npm install
npm run dev        # http://localhost:5173/static/planner/  and  /static/settings/
npm test
```

Local mode runs the real backend in the browser against an in-memory Jira (localStorage) holding a fictional ADMS project.
To start over: clear the site's localStorage.

## Put it in Jira

1. `forge login`, then `forge register` once (fills in the app id in `manifest.yml`).
2. `npm run deploy`, then `forge install --product jira --site <site>.atlassian.net`.
3. In a Jira project: **Project Planner** in the project sidebar. Settings: **Project settings → Apps → Project Planner** (project admins).

See [ADMIN.md](ADMIN.md) for what the app needs from Jira.

## Where the plan is stored

| What | Where |
|---|---|
| Tasks | Jira issues of the project (optionally narrowed by JQL) |
| Planned start / finish | Jira **Start date** and **Due date** |
| Dependencies | Jira issue links of one type (default *Blocks*: predecessor *blocks* successor) |
| Duration, mode, dependency type and lag, WBS parent/order, deadline, progress | Issue property `pmplanner` (hidden, per issue) |
| Calendar, holidays, scope, field mapping | Forge storage, per project |
| Baselines (up to 11), saved columns and zoom | Forge storage |

Every Jira read and write runs as the signed-in user, so Jira's permissions and issue security decide what each person sees and changes.

## How it fits together

| Path | Role |
|---|---|
| `src/scheduler/` | Engine, no dependencies: working-time calendar, CPM schedule (FS/SS/FF/SF, lag, slack, critical path, roll-ups, warnings), edit commands with undo |
| `src/jira-map.js` | Jira issues ⇄ plan, and what a save must write |
| `src/service.js` | Backend: settings, revision guard, chunked Jira writes, baselines |
| `src/index.js` | Forge resolver and Jira REST client |
| `src/io/` | MS Project XML (MSPDI), CSV, JSON backup |
| `src/fake-jira.js`, `src/demo.js` | In-memory Jira and demo project for `npm run dev` and tests |
| `static/planner/` | Planner page: DHTMLX Gantt (MIT) for drawing, `save.js` for the chunked save |
| `static/settings/` | Project settings page |

## Scheduling rules

- Durations and lags are working time on the project calendar (weekday hours and holidays); 1 day = the configured hours per day.
- Automatic tasks start as early as their links, the project start and their "start no earlier than" date allow. Dragging an automatic task sets that date (as in MS Project).
- Manual tasks keep their start date; a link they break is shown as a warning.
- Deadlines never move tasks; they reduce slack and warn when missed. Overdue = planned to finish before today and not done in Jira.
- Summary tasks take their dates from their subtasks. Links to or from summary tasks are not allowed.
- A dependency loop coming from Jira is reported and its closing link ignored; the planner refuses to create one.

## Known limits (P0)

- Every task is a Jira issue. Removing a task in the planner excludes the issue from the plan; it does not delete it.
- Edits stay in the browser until **Save**. Save writes only the changed issues, in chunks of 25–50, and lists anything Jira refused. Undo history is cleared after a save.
- If someone else saved after you loaded, your save is refused (export a JSON backup, reload, restore).
- No resources, scenarios, portfolio, constraints other than "start no earlier than", or native `.xlsx`/`.mpp` (use CSV and MS Project XML).
- Up to 5,000 issues per plan.

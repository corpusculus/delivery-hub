# Delivery Hub Teams

Team capacity planner for Jira Cloud: work queue, calendar, coverage, monthly capacity, PM outlook, estimates and timesheets, as an Atlassian Forge app. Free, MIT licensed.
Started from `team-planner.html`; the scheduler and screens are the same, now backed by Forge storage and Jira issues.

## See it locally

```sh
npm install
npm run dev        # http://localhost:5173/static/planner/  and  /static/settings/
npm test
```

Local mode runs the real backend in the browser (localStorage, no Jira). It starts with the fictional demo team.

## Put it in Jira

The app is registered as **Delivery Hub Teams** (Developer Space "Apps") and deployed to the Forge **production** environment.
It is eligible for Atlassian's *Runs on Atlassian* program: no data leaves Atlassian.

- **Deploy a new version:** `forge login` once, then `npm run deploy:prod` (tests, builds, deploys to production; `npm run deploy` goes to development). Admins accept new permissions with `forge install --upgrade` or from the app page in Jira.
- **Install on a site you administer:** `forge install -e production --product jira --site <site>.atlassian.net`
- **A company deploys it under its own account:** `npm run setup -- <site>.atlassian.net` (see [ADMIN.md](ADMIN.md), option B). Not for this copy: it registers a new app.
- **Install on someone else's site:** developer console → [Distribution](https://developer.atlassian.com/console/myapps/d480a29e-d346-449b-b4d8-8019c22c5279/manage/distribution) → enable sharing → copy the installation link → send it to that site's admin with [ADMIN.md](ADMIN.md).

In Jira: Apps → **Delivery Hub Teams**. Admins: Jira settings → Apps → **Delivery Hub Teams settings**. Team managers of a live team: **Settings** in the planner header (their own team; switching demo/live and adding teams stay with Jira admins and app managers, and choosing which Jira projects, filters and issues Delivery Hub Teams reads with Jira admins). App managers (Jira users and groups listed under *Settings → App managers*) have a Jira admin's rights in the app, except choosing what it reads from Jira, and also open **Settings** from the planner.

## How it fits together

| Path | Role |
|---|---|
| `manifest.yml` | Jira global page (planner), admin page (settings), issue panel (Team plan), Jira scopes, app storage |
| `src/index.js` | Forge resolver: KVS storage, Jira REST as the signed-in user |
| `src/service.js` | Backend logic: roles, redaction, revision checks, Jira refresh, settings |
| `src/shared/` | Scheduler (`model.js`), estimator, Jira mapping, settings validation, demo data; used by UI and backend |
| `static/planner`, `static/settings`, `static/issue` | Vanilla JS UI, built with Vite into `dist/` |

Estimation: Jira estimate or story points if the task type says so; otherwise P70 of the actual hours of ≥3 similar finished tasks
(same project+system → same system → same type), buffer up to P90; otherwise type default × system size × complexity factors.
Hours round up to slots (default 4h, so at most 2 tasks per person per day).

Agreed dates, per Jira issue: the Jira due date is what the project manager asks for, the Jira *Team date* field (settings) what the person doing
the work or the team manager answers in Delivery Hub Teams. Final when both are the same; Delivery Hub Teams then flags forecasts and changes that miss it. Delivery Hub Teams never sets the due date.
Choose and check the field under **Settings → Start → Agree dates with projects**. Project managers find proposals in **Project outlook → Dates to agree** and can open the linked Projects plan for review.

Capacity (`src/shared/capacity.js`, team manager): per person and month from today, gross hours − time off and holidays = net,
against planned work with buffers, private time, other Jira work (open issues of the settings' *Other Jira projects* assigned
to the team: remaining estimate, else original, spread over weekdays to the due date; no due date = provisional, spread over the horizon)
and monthly loads (per project: fixed, or the average of the hours logged in the last 3 complete months, else the default).
Loads go to the lead, then the backup, each up to the target utilization (85%); the rest is the uncovered gap. Health: under 50% underused,
up to the target healthy, up to 100% stretched, above over. Loads do not move ticket dates. It follows the open what-if.

Reserved time: each person's overhead (setting, hours per week), other Jira work and monthly loads are kept free on the
calendar as whole slots, Fridays first, from today for 26 weeks. Queued and started work pauses over it; fixed starts keep their date. PMs and members get only the
hours. Factors marked *No Fridays* (production) are never planned on a Friday.

The Releases page (everyone) shows the Jira versions of the connected projects, coming up and released; the sync script can create them from JFrog artifacts.
Tasks from other tools (Bugzilla, a Jira Server) come in through Jira: a sync script copies them into a connected project with the tool's label, and records each run on a sync issue that Delivery Hub Teams reads. Template and setup: [docs/SYNC.md](docs/SYNC.md).

## Support and privacy

- Support: https://github.com/corpusculus/delivery-hub/issues
- Privacy policy: [PRIVACY.md](PRIVACY.md)

## License

MIT, free of charge. See [LICENSE](LICENSE).

## Known limits (v1)

- Time is logged only in Jira (work logs). Search results carry up to 20 work logs per issue; an issue with more costs one more request.
- Monthly loads are measured once a month (and on request) from up to 2,000 issues with time logged; other Jira work reads up to 1,000 open issues at each refresh.
- Writes to Jira: work logs (optionally also time off taken, on chosen issues), on request the assignee, and the Team date with a comment when someone confirms or proposes a date. Optional (settings): status on start and finish, and comments when an issue's owner or finish changes (at most 20 per change).
- Automatic refresh every 5 minutes when Jira changed (and at least hourly) uses the app's own Jira access; manual refresh uses the team manager's.
- Monday–Friday workweek, with public holidays and per-person working days and hours.
- People, projects, systems and task types are archived, not deleted (the plan refers to them by position).
- The plan lives in one storage key per team (~240 KB, so a refresh takes at most 500 open issues, at ~370 bytes each in the plan; estimation history has its own key, the newest 1,500 records); a save that would not fit is refused with a message. Saves from the same revision are guarded so only one wins. Undo goes back one change.
- Teams are added and renamed, not deleted. The first team keeps the original storage keys.
- Support loads go to the lead, or the backup on the lead's days off; the Capacity page gives them to the lead up to the target, then the backup, so the two can differ in a busy month. PM and member previews use the reserved hours from their last load.

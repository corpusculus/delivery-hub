# Delivery Hub Teams — note for the Jira administrator

Delivery Hub Teams is a team planning app for Jira Cloud, built on Atlassian Forge (Atlassian hosts and runs it; there is no external server).
It was written by a team member as a private, free contribution under the MIT license (see LICENSE). It is not a Marketplace app.

## What it does

- Adds **Apps → Delivery Hub Teams**: work queue, team calendar, monthly capacity, project outlook and timesheets, for one or more planning teams.
- Adds a **Team plan** panel to Jira issues: who the issue is planned for, when, and the project forecast.
- Adds **Jira settings → Apps → Delivery Hub Teams settings** (admins only): team members, connected Jira projects, task types and estimation rules.
- Until an admin switches it to live mode, it only shows fictional demo data. Nothing is read from Jira in demo mode.

## Access it asks for

| Permission | Why |
|---|---|
| `read:jira-work` | Read issues and work logs of the projects you connect (and, if set, open issues assigned to the team in other projects you list), and check which issues a PM may see |
| `write:jira-work` | Log time as Jira work logs; when a team manager asks, set an issue's assignee; when someone confirms or proposes a date, set the issue's Team date and comment on it |
| `read:jira-user` | Find people when adding team members; check that the caller is a Jira admin for the settings page |
| `storage:app` | Store planning data (assignments, estimates, timesheets) in Forge storage inside this installation |

The app is eligible for Atlassian's *Runs on Atlassian* program: it runs and stores data only on Atlassian's platform, with no outside servers.

**What Delivery Hub Teams changes in Jira**, and only when someone acts in Delivery Hub Teams:
- *Log time* adds, edits or deletes the person's own Jira work log. Time is logged only in Jira.
- Optional, off until an admin sets it: members record time off they have taken as work logs on issues you choose (for example an internal `ABS` project), so it stays apart from customer work.
- *Set Jira assignee* (team manager only) updates that one issue.
- *Confirm* or *Propose a date* (the person planned for the issue, or the team manager) sets the issue's **Team date** field and adds a comment that mentions the project's managers.
- Optional, off until an admin sets it in Delivery Hub Teams settings: starting or finishing a task moves its issue to a chosen status,
  and a plan change that gives an issue a new owner or a later finish adds a comment that mentions the people concerned.
It changes nothing else. Every change is made as the person who acted, so Jira's own permissions apply.

**Reading:** a team manager's *Refresh* reads issues with their own Jira access. Every 5 minutes the app checks, with its own access, whether
anything changed in the connected projects and refreshes the plan if so (and at least once an hour). Project managers only see issue titles Jira lets them browse.

## Who sees what

Roles are set by an admin in Delivery Hub Teams settings and enforced in the app backend:
- **Team member:** their own assignments, calendar and timesheet.
- **Team manager:** the whole team plan, refresh from Jira, change the plan.
- **Project manager:** forecast, agreed dates and shared notes for their projects; issue titles only where Jira lets them browse the issue.
- **App manager:** Jira users and groups you list under *Settings → Start → App managers*. They have a Jira admin's rights in Delivery Hub Teams, in every team (settings, people and team managers, teams, the SAP export and the managers list), except choosing which Jira projects, filters and issues it reads (the 5-minute refresh reads them with the app's own access), and open settings from **Settings** in the planner. Empty by default: then only Jira admins have them.
Private time labels and personal timesheet notes are never sent to other people.

## Installing

Pick one:

**A. Install from the author's link.** The author deploys Delivery Hub Teams under their Atlassian developer account and sends an installation link.
Open the link, choose the site, review the permissions above, and confirm.

**B. Deploy it under the company's own account.** This is useful if apps must be owned by the company.

You need: [Node.js](https://nodejs.org) 22 or newer, and an Atlassian API token ([create one](https://id.atlassian.com/manage-profile/security/api-tokens)).

1. Download this repository (GitHub → *Code* → *Download ZIP*) and unzip it.
2. Open a terminal in that folder and run, with your own site name:
   ```sh
   npm run setup -- your-site.atlassian.net
   ```
3. Answer its questions: your Atlassian email and API token (first time only), the Developer Space (if asked),
   the terms, and the permissions listed above.

If a step fails, fix what it says and run the same command again. To update later, download the new version,
copy `relay-app-id.txt` from the old folder into the new one, and run the same command. That file holds your app's id.

A sandbox or test site is a good first stop.

## First-time setup (5 minutes)

Optional, before you connect a Jira project: check it is ready. In this folder, with a Jira admin's login set as `JIRA_CLOUD_URL`, `JIRA_CLOUD_EMAIL` and `JIRA_CLOUD_TOKEN`, run
`npm run prepare-jira -- ABC` (your project keys). It lists what is missing: time tracking, the Team date field (step 7), the fields on the project's screens, the permissions people need, and whether the app's 5-minute refresh can read the project.
Add `--fix` to turn on time tracking, create the Team date field and put the fields on the screens; it never changes permissions, and can only check team-managed projects.

1. Jira settings → Apps → **Delivery Hub Teams settings** → *Switch to live Jira data*.
2. **People:** add the team (search by name, or, once a project is connected, *Add people from your Jira projects* to add everyone assigned there in one go) and set each person's role. Skills are optional: work nobody on a project has the skill for goes to its lead and backup.
3. **Projects:** connect one pilot project; choose its lead, backup and project managers (people whose role is Project manager).
   One Jira project used for several customers or products (e.g. a support project split by component)? Connect it once per planning project. In each, choose *Split by* (Components, or a Jira field such as a custom *Project* field) and the values it takes. Issues go to the project whose value they carry, with that project's lead and backup; one project may leave the values empty to take the rest. If the field exists on one work type only (e.g. *Work order*), set *Only for work type*: other work types go to the project that takes the rest, or are ignored when listed as ignored work types. The *Overview* at the top of Projects shows each Jira project, how it is split, and the lead, backup and project managers.
4. Optional, **Task types:** issues no task type matches are planned as the first task type without rules (*Custom activity* by default), so the plan works without this step. The *Jira work types* table lists the work types your connected projects use; choose the task type each is planned as, or create one from it. Components and labels can narrow a type further. Under *Estimation → Complexity factors* a factor can switch on from a Jira field value, e.g. *Production ×2* for the production systems of a *System* field.
5. Optional, for the **Capacity** page: on a support project choose a *Monthly load* (measured from logged hours, or fixed hours), and under *Calendar → Monthly capacity* list other Jira projects whose work assigned to the team should count.
6. Optional, for **time not charged to customers**: create one Jira project (e.g. `INT`) with one open issue per kind (Time off, Sick leave, Training, Internal work). Do not connect it under Projects. In *Time off & internal*, choose that project and pick the issue for each kind. Everyone on the team needs *Browse projects* and *Work on issues* in it; restrict who else can browse it, since sick leave is health data.
7. Optional, for **agreed dates**: create a Jira custom field of type *Date picker* named **Team date**, add it to the screens of the connected projects, and enter its id (e.g. `customfield_10050`) under *Estimation → Team date field*. The project manager asks for a date with the issue's **Due date**; the person doing the work (or the team manager) confirms it or proposes another in Delivery Hub Teams, which sets the Team date. The date is final when the two are the same. The Jira issue panel shows both, with Delivery Hub Teams's forecast.
8. Optional, for **tasks and releases from other tools** (Bugzilla, a Jira Server, JFrog): see [docs/SYNC.md](docs/SYNC.md). A sync script you run copies them into a connected project; Delivery Hub Teams itself never connects to those tools.
9. Save, then press *Refresh from Jira now*. From then on the team manager can change the team's people, projects and rules from **Settings** in the planner, without a Jira admin; switching between demo and live data and adding teams stay with Jira admins and app managers, and choosing which Jira projects, JQL filters, other projects and time issues Delivery Hub Teams reads with Jira admins (the 5-minute refresh reads them with the app's own access). Issues that can't be planned (no task type at all, or a project without a lead or backup) are listed under *Needs mapping*. Only *Start*, *People* and *Projects* show at first; the other sections are under *More settings*.

## Support and privacy

Questions and bug reports: https://github.com/corpusculus/delivery-hub/issues. Privacy policy: https://github.com/corpusculus/delivery-hub/blob/main/apps/teams/PRIVACY.md

## Removing it

Jira settings → Apps → Manage apps → Delivery Hub Teams → Uninstall. Nothing in Jira itself was changed by Delivery Hub Teams.

## Known limits (first version)

Monday–Friday workweek (with public holidays and part-time days); history import uses the 1,000 most recently resolved
issues; refresh handles up to 500 open issues per team; up to 50 teams, each of up to about 30 people.
Timesheets and reports read time from up to 500 issues per period (a shorter period shows the rest).

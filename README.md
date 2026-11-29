# Delivery Hub

Four Jira Cloud apps (Atlassian Forge) for delivering projects to customers. Each one installs on its own, so a site
takes only what it needs. They share data through Jira itself (dates, versions, worklogs), never directly.

| App | Folder | What it does | In Jira |
|---|---|---|---|
| **Delivery Hub Systems** | [apps/systems](apps/systems) | Which servers and product versions run at each customer system, from reports; behind-release marks | Apps menu, admin page, ticket panel |
| **Delivery Hub Projects** | [apps/projects](apps/projects) | Project schedules: Gantt, dependencies, resources, costs, risks, and the portfolio of all projects | Project tab *Project plan*, Apps menu (portfolio), gadget, issue panel |
| **Delivery Hub Teams** | [apps/teams](apps/teams) | Team capacity: work queue, calendar, time off, estimates, timesheets, releases | Apps menu, admin page, ticket panel |
| **Delivery Hub Time** | [apps/time](apps/time) | *Time tracking (charged)* fields: hours worked and hours charged to the customer per worklog, with a charged hours report | Custom field type, issue Activity tab, Apps menu (report) |

How they meet in Jira today: Projects sets an issue's **Due date** (what the project needs); Teams answers with the
**Team date** (what the team can do) and plans around it.

## Work on them

Each app is its own Forge app with its own `package.json`, `manifest.yml` and app id. Run commands inside its folder:

```sh
npm install                  # here, at the top: installs all four apps
npm test                     # tests of all four apps
npm run dev                  # Teams preview with demo data: http://localhost:5173/static/planner/
```

Deploy and install: see each app's README (`npm run deploy`, or `npm run setup` for a company's own copy).
Publish to other sites (installation link or Atlassian Marketplace): [docs/PUBLISHING.md](docs/PUBLISHING.md).

Formerly: Systems = *Census* (`Assets`), Projects = *PM Planner* (`PMplanner`), Teams = *Team Planner Relay* (`Relay`), Time = *Time tracking (charged)* (`TimeTracking`).
Module keys, storage keys and issue properties kept their old names, so installed copies keep their data.

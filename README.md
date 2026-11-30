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

Deploy: in an app's folder, `npm run deploy` goes to development and `npm run deploy:prod` runs the tests, then goes to production
(both build first). Install on a company's own site: `npm run setup` (see each app's README).

### Update everything you have installed

Once the apps are registered (`forge register` put your app id in each `manifest.yml`) and installed on your site, one
command updates all of them:

```sh
npm run update -- yoursite.atlassian.net                       # all four apps, production
npm run update -- yoursite.atlassian.net teams time            # only these apps
npm run update -- yoursite.atlassian.net --env development     # another environment
```

It pulls the latest code (keeping your app ids), installs packages, then for each app builds, deploys and upgrades the
installation on your site. When an app asks for a new permission, the upgrade asks Jira for it; a site admin may have to
approve it under **Apps → Manage apps**.
Publish to other sites (installation link or Atlassian Marketplace): [docs/PUBLISHING.md](docs/PUBLISHING.md).

Formerly: Systems = *Census* (`Assets`), Projects = *PM Planner* (`PMplanner`), Teams = *Team Planner Relay* (`Relay`), Time = *Time tracking (charged)* (`TimeTracking`).
Module keys, storage keys and issue properties kept their old names, so installed copies keep their data.

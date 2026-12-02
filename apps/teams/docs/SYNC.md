# Tasks from other tools (Bugzilla, Jira Server)

Delivery Hub Teams only reads Jira Cloud. Tasks and releases from other tools reach it through Jira: a sync script copies them into a Jira Cloud project
that Delivery Hub Teams plans, and Delivery Hub Teams shows where each one comes from and whether the sync is running.

```
Bugzilla ─┐                      ┌─ CLD-210 "Login fails"   label from-bugzilla, link "Open in Bugzilla (4512)"
          ├─ scripts/sync.mjs ──►│
Jira Server┘   every 15 min      └─ INT-9 "Bugzilla sync"   the script records each run here (issue property relay.sync)
                                              │
                                              ▼
                                  Delivery Hub Teams: badge + filter "From Bugzilla", sync status on the team manager's home page
```

## Who owns what

| The original tool owns (the script copies it) | Jira Cloud owns (the script never touches it) |
|---|---|
| Title, open or closed | Assignee, estimate, due date and Team date, work logs, comments |

Status goes both ways, once:
- **Closed in the original** → the script moves the Cloud issue to Done, unless someone changed the Cloud issue after (for example reopened it): then it reports it as *needs a look*.
- **Done in Jira Cloud** → the script closes the original (Bugzilla: `RESOLVED FIXED`; Jira Server: the first transition to a done status), with a comment naming the Cloud issue.
  If someone changed the original after the Cloud issue was resolved (for example reopened it), the script does nothing and reports it as *needs a look* in Delivery Hub Teams, so a person decides.

Is copying data out of Jira allowed? Technically yes: the script uses Jira's REST API with an account you choose. Delivery Hub Teams itself sends nothing out,
so it stays a *Runs on Atlassian* app. Whether your company allows a script to read Jira Cloud and write to Bugzilla and Jira Server is your
Jira administrator's and security team's call (admins can restrict API tokens).

## Setup

**In Jira Cloud (a Jira administrator, once):**
1. A **sync account**, e.g. `sync-bot@yourcompany`, with an [API token](https://id.atlassian.com/manage-profile/security/api-tokens). It needs to create and edit issues in the target project and edit the sync issues.
2. One **sync issue** per tool in your internal project, e.g. `INT-9 Bugzilla sync` and `INT-10 Jira Server sync`. The script records each run on it. Move it to Done: Delivery Hub Teams reads it in any status, and an open one in a connected project would be planned as work.
3. The target project (e.g. `CLD`) is connected in Delivery Hub Teams settings → Projects, and its work type is mapped under Task types, so the copied issues get planned.

**In Delivery Hub Teams (Settings → Other tools):** add each tool: name, label (`from-bugzilla`), sync issue (`INT-9`), and how often the script runs.

**Where the script runs:** any machine with Node.js 18 or newer that reaches Bugzilla, the Jira Server and Jira Cloud. Copy `scripts/sync.mjs`
there and give it these settings as environment variables (for example in a file only that account can read):

| Variable | Example | |
|---|---|---|
| `JIRA_CLOUD_URL` | `https://yourcompany.atlassian.net` | |
| `JIRA_CLOUD_EMAIL`, `JIRA_CLOUD_TOKEN` | the sync account and its API token | secret |
| `CLOUD_PROJECT` | `CLD` | where new issues go |
| `CLOUD_ISSUE_TYPE` | `Task` | default `Task` |
| `BUGZILLA_URL`, `BUGZILLA_API_KEY` | `https://bugzilla.yourcompany`, a Bugzilla API key | secret; leave out to skip Bugzilla |
| `BUGZILLA_QUERY` | `product=Portal&component=Login` | which bugs; empty = all |
| `BUGZILLA_SYNC_ISSUE` | `INT-9` | |
| `BUGZILLA_LABEL`, `BUGZILLA_CLOSE_STATUS`, `BUGZILLA_CLOSE_RESOLUTION` | `from-bugzilla`, `RESOLVED`, `FIXED` | defaults shown |
| `JIRA_SERVER_URL`, `JIRA_SERVER_TOKEN` | `https://jira.yourcompany`, a personal access token | secret; leave out to skip |
| `JIRA_SERVER_JQL` | `project = SRV AND assignee in membersOf("team-x")` | which issues |
| `JIRA_SERVER_SYNC_ISSUE` | `INT-10` | |
| `JIRA_SERVER_LABEL` | `from-jira-server` | default shown |

Before the first run, check the Jira side with the same settings:

```sh
node check-jira.mjs            # read-only: login, project, permissions, labels, versions, sync issues
node check-jira.mjs --write    # plus one round trip: a test issue and a test version, deleted again at the end
```

Each line is ✓ or ✗ with what to fix. `--write` also records a test run on each sync issue, so the sync status in Delivery Hub Teams turns green within 5 minutes.

Then run the sync with `DRY_RUN=1`: it prints what it would create, update and close, and changes nothing.

```sh
DRY_RUN=1 node sync.mjs        # look first
node sync.mjs                  # then for real
```

Then schedule it, e.g. every 15 minutes with cron:

```
*/15 * * * *  cd /opt/relay-sync && set -a && . ./sync.env && node sync.mjs >> sync.log 2>&1
```

## Releases from JFrog

Each release artifact becomes a **Jira version** (Jira's own *Releases*) in the Jira project it belongs to: its name, its date, *released*,
and the link to the artifact in JFrog as the description. The **Releases** page of Delivery Hub Teams shows them to everyone: coming up, and released by month,
with *JFrog ↗* and *Jira ↗* buttons. Versions you plan by hand in Jira show there too, under *Coming up*, and the script marks them released
when the artifact appears.

If the release notes list Bugzilla tickets and a ticket has a Jira task (copied by this script), that task gets the version as its *Fix version*,
so Jira's release page lists it. Nothing is written to Bugzilla.

**Your part** is the `jfrog()` function in `sync.mjs`: find the release artifacts and read their release notes. The example in it takes one
folder per release under a path and finds lines like `Bug 4512` in `release-notes.txt`; change it to match your JFrog. It returns:

```js
{ project: 'CLD', name: 'Portal 2.4.1', date: '2026-11-27', url: 'https://…/releases-local/portal/2.4.1/', tickets: ['4512', '4520'] }
```

| Variable | Example | |
|---|---|---|
| `JFROG_URL`, `JFROG_TOKEN` | `https://jfrog.yourcompany/artifactory`, an access token that can read | secret; leave out to skip JFrog |
| `JFROG_REPO`, `JFROG_PATH` | `releases-local`, `portal` | where the release folders are |
| `JFROG_JIRA_PROJECT` | `CLD` | the Jira project the versions go in |
| `JFROG_NAME_PREFIX` | `Portal ` | version name = prefix + folder name |
| `JFROG_NOTES_FILE`, `JFROG_LIMIT` | `release-notes.txt`, `20` | the file to read, and how many newest folders |
| `JFROG_SYNC_ISSUE` | `INT-11` | add *JFrog* under Delivery Hub Teams settings → Other tools, with no label |

The sync account also needs *Administer projects* in that Jira project: Jira only lets project administrators create versions.

## Checking that it works

- **Delivery Hub Teams home page (team manager): Sync from other tools.** ✓ with the last run, or ✗ when the script has not run for twice its interval,
  the last run had errors, or Delivery Hub Teams cannot see the sync issue. The first error is shown; the full log is in `sync.log`.
- **Work queue:** filter *From* → *Bugzilla*, *Jira Server* or *Created in Jira*. Copied tasks carry a small badge.
- **In Jira:** every copied issue has the label and an *Open in Bugzilla / Jira Server* link to the original.

Delivery Hub Teams reads the sync issues every 5 minutes, so the status is at most 5 minutes behind the script.
The script looks at open tasks and tasks changed in the last 30 days in the original tools, so after a longer outage, close leftovers by hand.

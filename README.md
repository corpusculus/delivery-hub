# Census — system inventory for Jira

**The report is the truth.** Census replaces the SharePoint Excel files that record, per customer system, which servers it has
and which versions of the tracked products run on them. Versions come from the reporting tool's CSV, never from typing.
An import replaces a system's picture and Census records what changed. People edit only what a report cannot know:
customer, environment, notes.


## What is in it

| Where | What |
|---|---|
| **Census** (Jira apps menu) | Systems register: one row per system, a column per tracked product, filters (customer, environment, text, *product older than version*), Export CSV. Mixed versions are hatched amber (a half-finished upgrade); imports older than *stale after* are rust. |
| System page | Customer, environment, notes, last import; servers × products (servers behind the others are hatched); history of every import, newest first. Editors: Import report, Edit details, Archive. |
| Import | File + profile → preview (rows read, changes, dropped software, warnings, new systems to confirm) → save. Refused imports are logged. |
| Ticket panel (*System inventory*) | Reads the ticket's System field and shows each named system's versions and last import, or says the system is missing. |
| **Census settings** (Jira admin) | Tracked products with match names (`*` wildcard), import profiles (long/wide, column names, delimiter, header row) with a *Test with a file* button, System field and an options-vs-systems check, viewer/editor groups, stale-after days, web trigger URL + token, recent imports. |
| Web trigger | `POST <url>?system=Alpha&profile=Inventory%20tool`, `Authorization: Bearer <token>`, body = CSV. Answers `{ ok, system, servers, changes }` or `{ ok: false, error }`. Unknown systems are refused. |

## Run it

```sh
npm install
npm test          # parser, long/wide mapping, diff, versions, roles, import flow, web trigger token, demo seed
npm run dev       # the real service in the browser with demo systems; "Preview as" switches admin/editor/viewer
```

Local pages: `/static/inventory/`, `/static/settings/`, `/static/issue/`. *Reset demo* re-seeds.

## Deploy

```sh
forge register    # once: writes the real app id into manifest.yml (the one there is a placeholder)
npm run deploy    # builds dist/ and deploys to production
forge install     # pick the Jira site
```

Then in **Jira settings → Apps → Census settings**: add tracked products, check the import profile against a real report
(*Test with a file*), choose the System field, set editor groups, and create a web trigger token if the tool will send reports itself.

## Layout

| Path | Role |
|---|---|
| `manifest.yml` | global page, admin page, `jira:issueContext` panel, `webtrigger`, resolver |
| `src/index.js` | Forge wiring: KVS store with create-only claims, Jira client (as the user), group/admin cache, web trigger handler |
| `src/service.js` | Roles, import, saves with revision claims; store and Jira injected so it runs in tests and in the browser |
| `src/shared/` | `csv.js` parser, `import.js` mapping + snapshot + diff, `version.js` comparison, `validate.js` untrusted input |
| `static/` | Vanilla JS Custom UI (Vite): `inventory`, `settings`, `issue`, shared `common` |

## Where it differs from the design doc

- History is stored grouped by import (`log:<id>` = imports with their changes), newest 1,000 changes kept.
- Product column order is the order of the list in settings; there is no separate *order* field.
- Scope `manage:jira-configuration` is added for the System field options check (reading custom field options).
- Group membership and the admin flag are cached for 3 minutes per warm function container, not in storage.
- Renaming a tracked product leaves stored versions under the old name until the next import.

## Still open

- The questions in section 11 of the design doc (need a sample report).
- Forge limits not verified: resolver payload size for 5 MB uploads, web trigger body size and run time.
- `forge eligibility` says the web trigger makes Census **not eligible for Runs on Atlassian** ("webtrigger module that
  can egress data"). To regain it, drop the `webtrigger` module and rely on uploads.

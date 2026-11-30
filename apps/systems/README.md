# Delivery Hub Systems — system inventory for Jira

**The report is the truth.** Delivery Hub Systems replaces the SharePoint Excel files that record, per customer system, which servers it has
and which versions of the tracked products run on them. Versions come from the reporting tool's CSV, never from typing.
An import replaces a system's picture and Delivery Hub Systems records what changed. People edit only what a report cannot know:
customer, environment, notes.

## What is in it

| Where | What |
|---|---|
| **Delivery Hub Systems** (Jira apps menu) | Systems register: one row per system, a column per tracked product, filters (customer, environment, text, *product older than version*), Export CSV. Mixed versions are hatched amber (a half-finished upgrade); imports older than *stale after* are rust; a dot marks a product behind a release (filter: *Behind releases*). |
| System page | Customer, environment, notes, last import; servers × products (servers behind the others are hatched); history of every import, newest first. Editors: Import report, Edit details, Archive. |
| Import | File + profile → preview (rows read, changes, dropped software, warnings, new systems to confirm) → save. Refused imports are logged. |
| Ticket panel (*System inventory*) | Reads the ticket's System field and shows each named system's versions and last import, or says the system is missing. |
| **Delivery Hub Systems settings** (Jira admins and app managers; app managers open it with *Settings* on the Delivery Hub Systems page) | Tracked products with match names (`*` wildcard), release rules (mark and days per kind of newer release) and *Upload release list*, import profiles (long/wide, column names, delimiter, header row) with a *Test with a file* button, System field and an options-vs-systems check, viewer/editor groups, app managers (account ids and groups, with a Jira admin's rights in this app), stale-after days, web trigger URL + token, request templates (request + sample CSV per profile and for release lists, with Copy), recent imports. |
| Web trigger | `POST <url>?system=Alpha&profile=Inventory%20tool`, `Authorization: Bearer <token>`, body = CSV. Answers with fixed replies (`{"ok":true}`, 400 refused, 401, 405, 409, 500) so the app stays *Runs on Atlassian*; why a report was refused is in settings → Recent imports. Unknown systems are refused. With `?releases=1` the body is a release list instead (below). |

## Releases

A release list is a CSV with the columns `Product, Version, Released` (JFrog's upload date, a YYYY-MM-DD date or ISO time). A JFrog job
posts it to the web trigger with `?releases=1`, or an admin uploads it in settings. Products in a list replace their stored
versions (the newest 150 are kept); the others keep theirs. For each product, Delivery Hub Systems looks at the lowest installed version and
every newer release. The first part of the version that differs decides the kind: `3.8 → 3.9` release, `3.8.3 → 3.8.4` service
pack, `3.8.3.567 → 3.8.3.570` hotfix, `→ 3.8.3.567 CU9` critical update. A rule per kind gives a mark (off, notice, warning,
critical) once such a release has been out the given days; the most serious mark wins. Text after the numbers (`CU8`, `SP2`)
sorts after the release; `alpha`, `beta`, `rc` and other pre-release words sort before it.

## Run it

```sh
npm install
npm test          # parser, long/wide mapping, diff, versions, releases + marks, roles, import flow, web trigger token, demo seed
npm run dev       # the real service in the browser with demo systems; "Preview as" switches admin/editor/viewer
```

Local pages: `/static/inventory/`, `/static/settings/`, `/static/issue/`. *Reset demo* re-seeds.

## Install your own copy

Every company deploys Delivery Hub Systems under its own Forge developer account. Forge bills platform usage (storage reads and
writes, compute, logs) to whoever owns the app ID, not to the Jira site that installs it, so each copy pays only for itself.
A small team usually stays inside the free monthly allowance ([Forge pricing](https://developer.atlassian.com/platform/forge/forge-platform-pricing/)).

**For a Jira admin: three steps.** The full guide, with troubleshooting, is in [INSTALL.md](INSTALL.md).

1. Install **Node.js 22 LTS** from [nodejs.org](https://nodejs.org).
2. Get the code: `git clone https://github.com/corpusculus/delivery-hub.git`, or *Code → Download ZIP* and unzip it.
3. In its `apps/systems` folder, run:

   ```sh
   npm run setup
   ```

It asks for your Atlassian email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens)
(used only while it runs), lets Forge ask for a developer space and its terms, then asks for your Jira site
(`yourcompany.atlassian.net`). You need to be a Jira admin on that site. Behind the scenes it runs `forge register`
(once, so the app is yours), `npm run build`, `forge deploy -e production` and `forge install` (or `--upgrade`).
`npm run setup -- --dry-run` prints the steps without changing anything.

**To update**, run `npm run setup` again: in a git clone it pulls the latest code first; with a ZIP, unzip the new one
and run it there. Your app ID is remembered in `~/.census-forge.json`, so updates go to the same app. Moving to
another computer? Copy that file along, or the script creates a second app.

**Maintainer:** `npm run deploy` deploys the app ID in `manifest.yml` to development, `npm run deploy:prod` runs the tests and deploys it to production.

- **Only a browser?** Ask someone in your company with a terminal and Node.js (IT or a developer) to run `npm run setup`
  once, ideally under a company developer space. They can then share the install link from the developer console
  (*Distribution*) inside your company, and a Jira admin installs it from the browser.
- **Don't share your install link with other companies.** Their usage would be billed to you, and Forge has no spending cap.
- **Running it for your employer?** Put the app in a developer space owned by the company, so the company's billing account pays.
- **Where to see usage:** the developer console's *Usage and charges* page, with a breakdown per site.

Then in **Jira settings → Apps → Delivery Hub Systems settings**: add tracked products, check the import profile against a real report
(*Test with a file*), choose the System field, set editor groups, and create a web trigger token if the tool will send reports itself.

## Layout

| Path | Role |
|---|---|
| `manifest.yml` | global page, admin page, `jira:issueContext` panel, `webtrigger`, resolver |
| `src/index.js` | Forge wiring: KVS store with create-only claims, Jira client (as the user), group/admin cache, web trigger handler |
| `src/service.js` | Roles, import, saves with revision claims; store and Jira injected so it runs in tests and in the browser |
| `src/shared/` | `csv.js` parser, `import.js` mapping + snapshot + diff, `version.js` comparison, `releases.js` release lists + marks, `validate.js` untrusted input |
| `static/` | Vanilla JS Custom UI (Vite): `inventory`, `settings`, `issue`, shared `common` |
| `scripts/setup.mjs` | `npm run setup`: install or update Delivery Hub Systems as your own Forge app (sign-in, register once, build, deploy, install or upgrade) |

## Implementation notes

- History is stored grouped by import (`log:<id>` = imports with their changes), newest 1,000 changes kept.
- Product column order is the order of the list in settings; there is no separate *order* field.
- Scope `manage:jira-configuration` is added for the System field options check (reading custom field options).
- Group membership and the admin flag are cached for 3 minutes per warm function container, not in storage.
- Renaming a tracked product leaves stored versions under the old name until the next import.

## Still open

- Forge limits not verified: resolver payload size for 5 MB uploads, web trigger body size and run time.

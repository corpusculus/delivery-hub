# Publishing the apps on Atlassian Forge

How to get a Delivery Hub app from this repo onto other people's Jira sites: by an installation link, or on the
Atlassian Marketplace. Each of the four apps is its own Forge app and goes through these steps on its own.

Atlassian changes these screens often. The links point to their current docs; trust those over this page.

## 0. Once: your developer account

1. An Atlassian account with **two-step verification** on.
2. Node.js 22 or later, and the Forge CLI: `npm install -g @forge/cli`, then `forge login` (it asks for an API token from
   https://id.atlassian.com/manage-profile/security/api-tokens).
3. A free test site to install on: https://www.atlassian.com/try/cloud/signup?bundle=jira-software&edition=free

The `app.id` in each `manifest.yml` belongs to the account that registered it. If you are not that account, run
`forge register` in the app folder first: it makes a new app under your account and rewrites `app.id`.

## 1. Deploy to production and test

In the app's folder (`apps/teams`, `apps/projects`, `apps/systems`, `apps/time`):

```sh
npm install
npm test
npm run build                       # not in apps/time: it has no front-end build
forge lint
forge deploy -e production
forge install -e production --product jira --site <your-test-site>.atlassian.net
```

Teams, Projects and Systems also have `npm run deploy` (build and deploy to development), `npm run deploy:prod` (test, build, deploy to production) and `npm run setup` (register, deploy and install in one go).
Check the app works on the test site with a **non-admin** user too. Marketplace reviewers test on a fresh site.

## 2a. Share by installation link (no Marketplace)

Good for a few known customers, free, no review.

1. https://developer.atlassian.com/console/myapps/ → your app → **Distribution** → **Edit** under *Distribution controls*.
2. Choose **Sharing** (customers outside your organization), fill in the app details, select Jira, **Save changes**.
3. Copy the **installation link** and send it to the customer's **site admin**, with the app's `ADMIN.md` or `INSTALL.md`.

New versions: `forge deploy -e production` again. Admins accept new permissions on their **Connected apps** page.
Docs: https://developer.atlassian.com/platform/forge/distribute-your-apps/

## 2b. List on the Atlassian Marketplace

Anyone can then find and install it. Atlassian reviews it first (they aim for about a week).

> **Warning:** once an app is submitted to the Marketplace, its installation link stops working for new installs. To keep
> sharing by link, register a separate copy of the app (`forge register` in a copy of the folder) and share that one.

1. **Become a Marketplace partner.** Create the partner profile, accept the Marketplace Partner Agreement and finish
   partner verification. Start early: verification can take a while.
   https://developer.atlassian.com/platform/marketplace/onboarding-hub/plan/register-as-an-atlassian-marketplace-partner/
2. **Turn on sharing** for the app (step 2a, option **Sharing**). Apps set to *Sharing within organization* can't be listed.
3. **Free or paid.** Free needs nothing in the code. For paid, add this under `app:` in `manifest.yml`, check
   `context.license.active` in the app, and test only in development (production installs of paid apps are billed):
   ```yaml
   app:
     licensing:
       enabled: true
   ```
   https://developer.atlassian.com/platform/marketplace/listing-forge-apps/
4. **Create the listing** in the partner portal and link it to the Forge app: name, tagline, description, categories,
   logo, screenshots (take them on a test site with demo data).
   https://developer.atlassian.com/platform/marketplace/creating-a-marketplace-listing/
5. **Fill in the policy links and the Privacy & Security tab:** privacy policy, end-user terms (Atlassian has a
   standard customizable agreement), support contact, documentation. The apps run only on Atlassian (*Runs on Atlassian*):
   data stays in Forge storage and Jira, with no outside servers, analytics or tracking.
   Projects' import web trigger answers only with fixed responses (`type: static` in its manifest), which keeps it
   eligible; `forge eligibility -e production` confirms it for each app.
   https://developer.atlassian.com/platform/marketplace/security-privacy-tab/
6. **Explain every permission (scope).** Reviewers ask why each one is needed (see the table below).
7. **Submit for review** in the partner portal, answer reviewer questions, fix and resubmit until approved. Then install
   it from the Marketplace on a fresh site to check the listing end to end.
   https://developer.atlassian.com/platform/marketplace/app-approval-guidelines/

## What each app has ready and what it still needs

| | Teams | Projects | Systems | Time |
|---|---|---|---|---|
| Privacy policy | [PRIVACY.md](../apps/teams/PRIVACY.md) | needs one | needs one | [PRIVACY.md](../apps/time/PRIVACY.md) |
| End-user terms | needs one (or Atlassian's standard) | needs one | needs one | [TERMS.md](../apps/time/TERMS.md) |
| Admin guide | [ADMIN.md](../apps/teams/ADMIN.md) | [ADMIN.md](../apps/projects/ADMIN.md) | [INSTALL.md](../apps/systems/INSTALL.md) | [README](../apps/time/README.md) |
| Logo, 512 px | `assets/icon-512.png` | needs one | needs one | `assets/icon-512.png` |
| Listing copy | [MARKETPLACE.md](../apps/teams/docs/MARKETPLACE.md) | needs it | needs it | needs it |

Use these links in the listing: privacy policy and terms as `https://github.com/corpusculus/delivery-hub/blob/main/apps/<app>/PRIVACY.md`,
support as https://github.com/corpusculus/delivery-hub/issues.

### Why each permission is needed

| Scope | Apps | Why |
|---|---|---|
| `read:jira-work` | all | read the issues, projects, versions and work logs the app plans or reports on |
| `write:jira-work` | Teams, Projects, Time | set dates and issue properties, log work, add comments |
| `read:jira-user` | all | show people's names and avatars, check who may see what |
| `manage:jira-configuration` | Systems, Time | read custom field contexts and their options (Jira asks for this scope to list them); Time also reads and writes its field's context settings |
| `storage:app` | all | keep the app's own settings and data in Forge storage |
| `styles: unsafe-inline` | Teams, Projects, Systems | inline styles in the app's pages; no inline scripts |

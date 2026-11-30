# Installing Delivery Hub Systems: guide for a Jira admin

Delivery Hub Systems runs as **your own Forge app** on your Jira Cloud site. Forge bills its usage to the app's owner, which is you
or your company, never the people who wrote Delivery Hub Systems. A small team usually stays inside Forge's free monthly allowance.

It takes about 15 minutes the first time. You need:

- **Jira admin rights** on the site where Delivery Hub Systems goes.
- **An Atlassian account.** The one you use for Jira works.
- **A computer with a terminal**: Windows (PowerShell), macOS (Terminal) or Linux.

## 1. Install Node.js

Download **Node.js 22 LTS** from [nodejs.org](https://nodejs.org) and install it with the default options.
Then open a **new** terminal window, so the terminal finds Node.js.

## 2. Get the code

- **With git:** `git clone https://github.com/corpusculus/delivery-hub.git`, then `cd delivery-hub/apps/systems`.
- **Without git:** on [the repository page](https://github.com/corpusculus/delivery-hub) choose *Code → Download ZIP*, unzip it, and open a terminal in its `apps/systems` folder.

## 3. Run the setup

```sh
npm run setup
```

It goes through six steps and stops with a clear message if one fails. It asks you for:

| When | What to enter |
|---|---|
| **Signing in to Atlassian** | Your Atlassian email, then an API token. Create the token at [id.atlassian.com → Security → API tokens](https://id.atlassian.com/manage-profile/security/api-tokens); if it asks for an app, choose **Forge**. The token stays hidden while you type it, is used only while the setup runs, and is not saved. |
| **Your own Delivery Hub Systems app** (first time only) | Forge asks which **developer space** the app belongs to and to accept its terms. Pick your company's space if there is one, so the company's billing account owns the app. |
| **Installing on your Jira site** | Your site address, for example `yourcompany.atlassian.net`. Forge then shows what Delivery Hub Systems may access; confirm it. |

When it prints **✓ Delivery Hub Systems is ready**, you're done.

To see the steps without changing anything, run `npm run setup -- --dry-run`.

## 4. Set up Delivery Hub Systems in Jira

Go to **Jira settings → Apps → Delivery Hub Systems settings**:

1. **Tracked products:** the products whose versions Delivery Hub Systems follows.
2. **Import profile:** check it against a real report with *Test with a file*.
3. **System field:** the Jira field that links tickets to systems.
4. **Editor groups:** who may import and edit. Everyone else can view.
   **App managers** (people by account id, or groups) get the same rights as a Jira admin in this app, settings included; they open settings with *Settings* on the Delivery Hub Systems page. Empty = Jira admins only.
5. **Web trigger token:** only if your reporting tool will send reports itself. The settings page has request templates and a sender guide.

## Updating

Run `npm run setup` again:

- **With git**, it fetches the latest code first.
- **With a ZIP**, unzip the new version and run it in that folder.

The setup remembers your app ID in `.census-forge.json` in your home folder (`C:\Users\<you>\` on Windows,
`~/` on macOS and Linux), so updates go to the same app. **Moving to another computer? Copy that file along**,
or the setup creates a second app.

## Removing Delivery Hub Systems

Go to **Jira settings → Apps → Manage apps → Delivery Hub Systems → Uninstall**.

## When something goes wrong

| Message | What to do |
|---|---|
| `Delivery Hub Systems needs Node.js 22 or newer` | Install Node.js 22 LTS (step 1) and open a new terminal. |
| `npm` is not recognized | Close the terminal and open a new one after installing Node.js. |
| `Sign-in failed` | The email must match your Atlassian profile exactly. Create a new API token and try again. |
| `forge register failed` | Accept the Forge terms when asked, and check that you can create apps in the chosen developer space. |
| `forge install failed` | You must be a Jira admin on that site, and the address must look like `yourcompany.atlassian.net`. |
| `Could not update from git` | You changed files in the folder. Run `git status` to see which, or download a fresh copy. |
| A second Delivery Hub Systems app appeared | `.census-forge.json` was missing. Remove the extra app in the [developer console](https://developer.atlassian.com/console/myapps/), put the file back, and run the setup again. |

## Who pays, in short

- The **owner of the app** pays Forge usage above the free allowance. That's you, or your company's developer space.
- **Don't share your app's install link with other companies.** Their usage would be billed to you, and Forge has no
  spending cap. Each company should run this setup itself.
- **To see usage**, open the [developer console](https://developer.atlassian.com/console/myapps/) and go to *Usage and charges*.

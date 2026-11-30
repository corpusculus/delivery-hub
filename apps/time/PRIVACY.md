# Privacy policy

*Last updated: 2026-11-30*

This policy covers the Jira Cloud app **Delivery Hub Time** (formerly *Time tracking (charged)*) ("the app").

## What the app stores

- **Worklogs** logged through the app's fields. Each worklog holds:
  - the issue ID and field ID,
  - the **Atlassian account ID** of the person who logged it,
  - the work date, the time spent, the charged time and the work description,
  - when the worklog was created.
- **Field values**: the totals of each field (estimate, time spent, remaining, charged), stored by Jira as a custom field value on the issue.
- **Field settings**: hours per day and days per week, stored by Jira with the field's configuration.
- **App managers**: the Atlassian account IDs and Jira group names allowed to change the settings, in the app's Forge storage.

The app does not store names, email addresses or avatars. It reads display names from Jira when it shows or exports worklogs.

## Where the data is

All data stays on Atlassian's cloud platform:
- worklogs in the app's Forge storage, which Atlassian hosts;
- field values and settings in your Jira site.

The app has no servers of its own and makes no connections outside Atlassian. It sends no analytics and uses no tracking. CSV exports are built in your browser and saved to your computer.

## Who can see or change it

The app checks each person's Jira permissions before it shows or changes data:
- **seeing** worklogs needs the Browse projects permission;
- **logging work** needs Work on issues;
- **changing estimates** needs Edit issues;
- **editing or deleting a worklog** needs Edit/Delete own worklogs (for the author) or Edit/Delete all worklogs.

## How long it is kept

A worklog is kept until someone deletes it or the app is uninstalled. After an uninstall, Atlassian handles the app's Forge storage according to the Forge platform's data retention rules.

## Contact

Questions or requests: [open an issue on GitHub](https://github.com/corpusculus/delivery-hub/issues).

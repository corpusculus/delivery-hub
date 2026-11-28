# Project Planner — for Jira admins

## Permissions the app asks for

- `read:jira-work`, `write:jira-work`: read the project's issues; write Start date, Due date, summary, the `pmplanner` issue property and issue links when a user saves a plan.
- `read:jira-user`: show assignees.
- `storage:app`: the project calendar, settings and baselines, kept in Forge storage (no data leaves Atlassian).

All Jira calls run as the signed-in user: people only see issues they can browse and only change issues they can edit.

## Before the first save

- **Start date** and **Due date** must be on the edit screen of the issue types in the plan. Otherwise Jira refuses the save
  for those issues ("cannot be set… not on the appropriate screen") and the planner lists them.
- Users need *Edit issues* and *Link issues* in the project; *Create issues* to add tasks or import plans.
- Project admins choose the calendar, the scope JQL, the dependency link type and the Start date field in
  **Project settings → Apps → Project Planner**.
- RAID items and change requests are created as issues of type Risk / Change request when the project has them, otherwise as the
  project's task type, with a `raid-…` or `change-request` label. Users need *Create issues* for that.
- Jira admins choose resource managers, finance viewers and portfolio managers on the Portfolio planner → Directory & access.
- The dashboard gadget and portfolio read projects as the viewer; projects they cannot browse are left out.
- Saves by project admins don't send notification emails; other users' saves notify watchers as normal Jira edits do.

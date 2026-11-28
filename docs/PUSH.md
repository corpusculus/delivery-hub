# Pushing tasks from a script

Relay has a web trigger (an HTTPS address) that a script can call to:
- add, update or remove **its own tasks**, for work that is not in Jira (from a build tracker, a spreadsheet or another tool), and
- set the estimate and earliest start of **Jira issues already in the plan**.

It stays off until you set a token. Every push is all or nothing: if one task is wrong, nothing is changed.

## Setup (once, about 5 minutes)

You need the Forge CLI and must be logged in (`forge login`), in this folder.

1. Make a secret token and store it encrypted in Forge:
   ```sh
   openssl rand -hex 32                     # copy the output
   forge variables set --encrypt -e production RELAY_PUSH_TOKEN <the token>
   ```
2. Deploy, so the app picks up the trigger and the token: `npm run deploy`
   (with option B of [ADMIN.md](../ADMIN.md), run `npm run setup -- <site>.atlassian.net` again).
3. Get the address for your site:
   ```sh
   forge webtrigger create -e production
   ```
   Choose the site and `relay-push`. It prints a URL like `https://<id>.webtrigger.atlassian.app/public/<token>`.
4. Give your script the URL and the token. Keep both secret, as you would a password: the URL is public on the internet and the token is what protects it.
   To change the token, run step 1 again with a new value and deploy.

To turn pushes off, remove the variable (`forge variables unset -e production RELAY_PUSH_TOKEN`) and deploy.

## Sending a push

```sh
curl -X POST "$RELAY_PUSH_URL" \
  -H "Authorization: Bearer $RELAY_PUSH_TOKEN" \
  -H "Content-Type: application/json" \
  --data @tasks.json
```

Or from Node 18+:

```js
const res = await fetch(process.env.RELAY_PUSH_URL, {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + process.env.RELAY_PUSH_TOKEN, 'Content-Type': 'application/json' },
  body: JSON.stringify({ tasks })
});
if (!res.ok) throw new Error('Relay push failed: HTTP ' + res.status);
```

| Answer | Meaning |
|---|---|
| `200` `{"ok":true}` | Saved. The plan shows it, and the change history says *Script: Pushed N tasks*. The team manager can undo it like any other change. |
| `400` | Refused, nothing changed. The reason (e.g. `Task 3: unknown project.`) is in the app logs: `forge logs -e production`. |
| `401` | Wrong or missing token, or pushes are off. |
| `409` | Someone changed the plan at the same moment. Send the same push again. |

The answer cannot carry the reason itself: Relay uses a *static* web trigger, the only kind that keeps the app eligible for Runs on Atlassian.

## The JSON

Template: [push-template.json](push-template.json).

```json
{
  "team": "t0",
  "tasks": [
    { "id": "BUILD-1042", "name": "Migrate customer feed to v2", "project": "Website", "system": "Integration",
      "type": "Test integration", "hours": 16, "buffer": 4, "start": "2026-12-07", "owner": "Ana Silva", "urgent": false, "source": "Build tracker" },
    { "id": "BUILD-1043", "hours": 24 },
    { "id": "BUILD-0999", "remove": true },
    { "key": "WEB-123", "hours": 12, "buffer": 2, "start": "2026-12-14" }
  ]
}
```

- `team`: optional, default `t0` (the first team). Other teams are `t1`, `t2`, … in the order they were added.
- `tasks`: 1 to 200 per push. Send more in several pushes.

**Your own tasks** (identified by `id`):

| Field | New task | Existing task | Notes |
|---|---|---|---|
| `id` | required | required | Your id: 1–40 letters, digits, `.`, `-`, `_`. The same id updates the same task, so sending a push twice is safe. |
| `name` | required | optional | Up to 70 characters. |
| `project`, `system`, `type` | required | ignored | Names as in Relay settings (not case sensitive). Someone on the project must cover the system. |
| `hours` | required | optional | Expected effort. Rounded up to slots (4 h by default). |
| `buffer` | optional, 0 | with `hours` | Extra hours kept free after the work. When you send `hours` without `buffer`, the buffer becomes 0. |
| `start` | optional | optional | `YYYY-MM-DD`: not planned before this day. |
| `owner` | optional | optional | A team member's name in Relay: planned for them when they can take it. |
| `urgent` | optional | ignored | `true` puts the new task at the top of the queue; otherwise it goes last. |
| `source` | optional | optional | Shown as the estimate's source. Default *Pushed by script*. |
| `remove` | n/a | `true` | Takes the task out of the plan. Removing an unknown id is fine. A started task cannot be removed: finish it in the planner. |

**Jira issues** (identified by `key`): only `hours`, `buffer` and `start`. The issue must already be in the plan (its project connected, and refreshed).
An estimate set this way stays through later refreshes, as when the team manager edits it. Owner and name come from Jira.

## Good to know

- Pushed tasks count toward the plan's size limit (about 1,000 open tasks per team, see [README](../README.md#known-limits-v1)).
- Tasks are matched to projects, systems, task types and people by name. If you rename one in Relay settings, update your script.
- Anyone with the URL and the token can change the plan of every team. Give them only to the script.

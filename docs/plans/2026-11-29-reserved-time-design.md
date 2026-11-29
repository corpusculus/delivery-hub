# Reserved time and the production Friday rule (Delivery Hub Teams)

Approved 2026-11-29.

## Problem

The PM's Schedule view shows a person as free when they are busy with work the Teams plan does not schedule:
open issues of the *Other Jira projects* setting, monthly support loads, and meetings/overhead. Those are counted only
on the monthly Capacity page, which PMs can't open. PMs book the "free" time and tasks land late.
Separately, production work must not happen on Fridays, and Teams has no notion of production.

Goal: honest free time without the team manager planning every hour, and no production work on Fridays.

## 1. Reserved hours per person per week

reserved = overhead + other Jira work + monthly support loads.

- **Overhead**: new general setting *Overhead hours per week* (default 0, so existing teams don't change). Scaled by the
  share of the week the person works (time off, holidays, their working days): 10 h, away 2 of 5 days → 6 h.
- **Other Jira work**: each `state.external` issue's remaining hours spread over the weekdays from today to its due date
  (no due date: over the horizon; overdue: today), as `capacity()` does now. Goes to the issue's assignee.
- **Monthly support loads** (`monthlyLoad()`): the project's hours per month, spread over the month's weekdays,
  go to the project's **lead**. In weeks the lead is on time off, the part for their away days goes to the **backup**.

## 2. Placement

- Whole slots, per person per week, **Fridays first**, then backwards through the week (Thursday's last slot, …).
- The fraction that does not fill a slot carries over to the next week (10 h at 4 h slots → 8, 12, 8, 12 …).
- Planning order: started tasks and fixed starts first; then reserved time in the free slots left; then the queue.
  Reserved slots are unavailable to queued tasks (like private time). A started task runs across them as it does over private time.
- If a week's reserved time exceeds the person's free slots, the whole week is reserved and the team manager sees
  an insight: "<name> has more other work than time in the week of <date>".
- From today on only; past weeks are not reserved.

## 3. What each role sees

- **PM**: a grey **Reserved** block, no details. Free blocks and "Xh free" exclude reserved slots.
- **Team manager and the person**: the same block; hover shows the parts, e.g. "Overhead 10 h · Other Jira work 4 h · OPS support 6 h".
- Inside reserved time nobody plans anything: people choose when they do meetings, tickets and support. Starting tasks,
  private time and time off work as today.

## 4. No production work on Fridays

- A complexity factor gets a checkbox **Production: no work on Fridays** (`noFriday: true`). It is switched on as factors
  already are: by Jira label or a value of a Jira field (e.g. Environment = Production), or on the project. Multiplier may stay 1.
- A task with such a factor (issue or project factor) is never planned on a Friday: its work skips Friday slots.
- A fixed start that would put production work on a Friday is refused with a message.
- The add-task form shows a **Production** checkbox when such a factor exists, so tasks added in Teams can be marked.

## 5. Capacity page

Keeps its numbers (other Jira work, support loads) and adds an **Overhead** column. Reserved slots are not counted again.

Known difference: Capacity gives support to the lead up to the target utilization, then the backup; reserved time gives it
to the lead, or the backup while the lead is away. In a busy month the two pages can differ on who carries support.

## 6. Tests

- Reservation: overhead scaling, carry-over between weeks, time off, lead → backup while away, overflow insight, nothing before today.
- Friday rule: production task skips Friday (Thursday start → finishes Monday); Friday fixed start refused; non-production unaffected.
- Scenario: lead on vacation, backup busy on another Jira project → PM's free time excludes that work; a QA task lands in the backup's real free time.

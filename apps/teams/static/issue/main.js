// Jira issue panel: how Delivery Hub Teams plans this issue. The backend reads the issue from Forge's context.
import { call } from '../common/backend.js';
import { $, esc } from '../common/ui.js';

function show(r) {
  if (!r.planned) { $('view').innerHTML = '<p class="sub">This issue is not in a team plan. It appears once its project is connected in Delivery Hub Teams settings and the plan is refreshed.</p>'; return; }
  const row = (label, value) => (value ? '<dt>' + label + '</dt><dd>' + esc(value) + '</dd>' : '');
  // The person planned for it, or the team manager, answers the asked date here instead of opening the planner.
  const a = r.answer, confirm = a?.asked && r.dateStatus !== 'final' ? '<button type="button" ' + (a.atRisk ? '' : 'class="primary" ') + 'data-confirm>Confirm ' + esc(r.asked) + '</button>' : '';
  const answer = a ? '<form id="answer"><p class="sub">' + (r.dateStatus === 'final' ? 'The date is agreed. Propose another if it changes.' : a.asked ? 'The project manager asks for ' + esc(r.asked) + '.' : 'No date asked yet. You can still say when it will be done.') + '</p>' +
    (a.atRisk ? '<p class="late">The forecast runs past the requested date. Propose a date you can commit to.</p>' : '') +
    '<div class="answer-row">' + (a.atRisk ? '' : confirm) + '<input type="date" name="date" required value="' + esc(a.suggest) + '" aria-label="Date you can commit to"><input name="note" maxlength="300" placeholder="Why (optional)" aria-label="Why (optional, shown to the project manager)"><button ' + (a.atRisk ? 'class="primary"' : '') + '>Propose date</button>' + (a.atRisk ? confirm : '') + '</div><p class="late" id="answerError" role="alert"></p></form>' : '';
  $('view').innerHTML = '<span class="td-status s-' + r.status.toLowerCase().replace(/ /g, '-') + '">' + esc(r.status) + '</span><dl>' +
    row('From', r.src) + row('Planned for', r.owner) + row('When', r.window) + row('Waiting for', r.waiting) + row('Effort', r.work + ' + ' + r.buffer + ' buffer') +
    row('Forecast finish', r.likely === r.latest ? r.latest : 'likely ' + r.likely + ', latest ' + r.latest) +
    row('Agreed date', ({ final: 'Final: ' + r.asked, asked: 'Asked for ' + r.asked + ' · waiting for the team', open: (r.asked ? 'Asked for ' + r.asked : 'No date asked') + ' · team says ' + r.promised + ' · not agreed yet' }[r.dateStatus] ?? '') + (r.missesFinal ? ' · the forecast misses it' : '')) +
    row('Project', r.project) + row('Project forecast', r.projectForecast + (r.due && r.due !== 'No date' ? ' · requested ' + r.due : '')) + row('Team', r.team) + '</dl>' + answer;
  if (!a) return;
  const send = async (date, note) => {
    for (const b of $('answer').querySelectorAll('button')) b.disabled = true;
    try { await call('answerDate', { team: r.teamId, taskId: a.taskId, date, note }); await load(); }
    catch (e) { $('answerError').textContent = e.message; for (const b of $('answer').querySelectorAll('button')) b.disabled = false; }
  };
  $('answer').querySelector('[data-confirm]')?.addEventListener('click', () => send(a.asked, ''));
  $('answer').onsubmit = e => { e.preventDefault(); const f = new FormData(e.target); send(f.get('date'), f.get('note')); };
}

const load = () => call('issuePlan').then(show, e => { $('view').innerHTML = '<p class="late">' + esc(e.message) + '</p>'; });
load();

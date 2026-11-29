// Jira ticket panel: the inventory of the systems in the ticket's System field. The backend reads the ticket from Forge's context.
import { call, openApp } from '../common/backend.js';
import { $, esc, day, ageDays, versionCell } from '../common/ui.js';

const MESSAGES = {
  'no-field': 'A Jira admin has not chosen the System field in Delivery Hub Systems settings yet.',
  empty: 'No system on this ticket.'
};

call('issue').then(r => {
  if (r.state !== 'ok') { $('view').innerHTML = '<p class="sub">' + MESSAGES[r.state] + '</p>'; return; }
  $('view').innerHTML = r.systems.map(({ name, entry: s }) => !s
    ? '<div class="sys"><header><h2>' + esc(name) + '</h2></header><p class="callout">This system is not in the inventory. Fix the System field, or import a report for it in Delivery Hub Systems.</p></div>'
    : '<div class="sys"><header><h2>' + esc(s.name) + ' <span class="env ' + esc(s.environment) + '">' + esc(s.environment) + '</span>' + (s.archived ? ' <span class="tag">Archived</span>' : '') + '</h2><button data-id="' + esc(s.id) + '">Open</button></header><dl>' +
      r.products.filter(p => s.products[p]).map(p => '<dt>' + esc(p) + '</dt><dd>' + versionCell(s.products[p], r.behind[p]?.[s.products[p][0]]) + '</dd>').join('') +
      '<dt>Last import</dt><dd><span class="stamp' + (ageDays(s.lastImport?.at) > r.staleDays ? ' stale' : '') + '">' + day(s.lastImport?.at) + '</span> · ' + s.servers + ' server' + (s.servers === 1 ? '' : 's') + '</dd></dl></div>').join('');
  document.querySelectorAll('[data-id]').forEach(b => { b.onclick = () => openApp('/system/' + b.dataset.id); });
}, e => { $('view').innerHTML = '<p class="error">' + esc(e.message) + '</p>'; });

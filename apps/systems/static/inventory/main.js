// Delivery Hub Systems global page: the systems register, one page per system, and report import.
// Routes: '' = systems, '/system/<id>' = a system, '/settings' = settings (the Jira admin page is for Jira admins only, so app managers open them here). In Jira the path lives in Jira's URL (Forge history), locally in the hash.
import { call, isLocal } from '../common/backend.js';
import { $, esc, options, modal, closeModal, toast, downloadCsv, day, ageDays, readFile, versionCell, behindMark } from '../common/ui.js';
import { compareVersions, versionRange } from '../../src/shared/version.js';
import { MAX_BYTES } from '../../src/shared/import.js';

const ENVS = [['production', 'Production'], ['test', 'Test'], ['other', 'Other']];
const filter = { q: '', customer: '', env: '', product: '', older: '', archived: false, only: '' };
let sort = { key: 'name', dir: 1 }, data = null, history = null;

const path = () => (isLocal ? location.hash.slice(1) : history.location.pathname);
const go = p => (isLocal ? (location.hash = p) : history.push(p || '/'));
const canEdit = role => role === 'editor' || role === 'admin';
const fail = e => { $('view').innerHTML = '<section class="hero"><div><h1>Delivery Hub Systems</h1><p class="error">' + esc(e.message) + '</p></div></section>'; };

function route() {
  scrollTo(0, 0);
  const m = path().match(/^\/system\/([\w-]+)/), settings = path() === '/settings';
  $('systemsLink').hidden = !settings;
  if (settings) $('settingsLink').hidden = true;
  (settings ? import('../settings/main.js').then(s => s.load()) : m ? showSystem(m[1]) : showList()).catch(fail);
}

// ---------------- systems register ----------------
const isMixed = s => Object.values(s.products).some(r => r && r[0] !== r[1]);
const isStale = s => ageDays(s.lastImport?.at) > data.staleDays;
const markOf = (s, p) => s.products[p] && data.behind[p]?.[s.products[p][0]];
const isBehind = s => Object.keys(s.products).some(p => markOf(s, p));

function visible() {
  const q = filter.q.trim().toLowerCase();
  const rows = data.systems.filter(s =>
    (filter.archived || !s.archived) &&
    (!q || [s.name, s.customer].some(v => String(v ?? '').toLowerCase().includes(q))) &&
    (!filter.customer || s.customer === filter.customer) &&
    (!filter.env || s.environment === filter.env) &&
    (!filter.product || !filter.older.trim() || (s.products[filter.product] && compareVersions(s.products[filter.product][0], filter.older.trim()) < 0)) &&
    (filter.only !== 'mixed' || isMixed(s)) && (filter.only !== 'stale' || isStale(s)) && (filter.only !== 'behind' || isBehind(s)));
  const key = s => (sort.key === 'name' ? s.name : sort.key === 'customer' ? s.customer ?? '' : sort.key === 'env' ? s.environment : sort.key === 'import' ? s.lastImport?.at ?? '' : s.products[sort.key]?.[0] ?? '');
  const cmp = data.products.includes(sort.key) ? compareVersions : (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
  return rows.sort((a, b) => cmp(key(a), key(b)) * sort.dir || a.name.localeCompare(b.name));
}

async function showList() {
  data = await call('boot');
  $('settingsLink').hidden = data.role !== 'admin';
  const live = data.systems.filter(s => !s.archived), customers = [...new Set(data.systems.map(s => s.customer).filter(Boolean))].sort();
  const tally = (n, label, only, cls = '') => only
    ? '<button class="' + cls + '" data-only="' + only + '" aria-pressed="' + (filter.only === only) + '"><b>' + n + '</b><span>' + label + '</span></button>'
    : '<div><b>' + n + '</b><span>' + label + '</span></div>';
  $('view').innerHTML =
    '<section class="hero"><div><h1>Systems</h1><p>Every customer system with the versions its last report found. Versions come from reports, never from typing; mixed versions are <code class="v mixed">hatched</code>, reports older than ' + data.staleDays + ' days are <span class="stamp stale">rust</span>, and a dot <span class="behind warn"></span> means a newer release has been out longer than the release rules allow (hover it for which).</p></div>' +
    '<div class="row"><button id="export">Export CSV</button>' + (canEdit(data.role) ? '<button class="primary" id="import">Import report</button>' : '') + '</div></section>' +
    '<div class="tally">' + tally(live.length, 'Systems') + tally(live.reduce((n, s) => n + s.servers, 0), 'Servers') +
      tally(live.filter(isMixed).length, 'Mixed versions', 'mixed', 'warn') + tally(live.filter(isStale).length, 'Stale reports', 'stale', 'stale') + tally(live.filter(isBehind).length, 'Behind releases', 'behind', 'stale') + '</div>' +
    '<section class="sheet"><div class="filters">' +
      '<label>Search<input id="q" type="search" placeholder="System or customer" value="' + esc(filter.q) + '"></label>' +
      '<label>Customer<select id="customer">' + options([['', 'All customers'], ...customers.map(c => [c, c])], filter.customer) + '</select></label>' +
      '<label>Environment<select id="env">' + options([['', 'All'], ...ENVS], filter.env) + '</select></label>' +
      '<label>Product older than<span class="older"><select id="product">' + options([['', 'Any product'], ...data.products.map(p => [p, p])], filter.product) + '</select><em>&lt;</em><input id="older" placeholder="4.2" value="' + esc(filter.older) + '"></span></label>' +
      '<label class="check"><input type="checkbox" id="archived"' + (filter.archived ? ' checked' : '') + '> Archived</label>' +
    '</div><div class="scroll" id="table"></div></section>';
  for (const id of ['q', 'older']) $(id).oninput = e => { filter[id] = e.target.value; renderTable(); };
  for (const id of ['customer', 'env', 'product']) $(id).onchange = e => { filter[id] = e.target.value; renderTable(); };
  $('archived').onchange = e => { filter.archived = e.target.checked; renderTable(); };
  document.querySelectorAll('[data-only]').forEach(b => { b.onclick = () => { filter.only = filter.only === b.dataset.only ? '' : b.dataset.only; showList().catch(fail); }; });
  $('export').onclick = exportCsv;
  if ($('import')) $('import').onclick = () => importDialog('');
  renderTable();
}

function renderTable() {
  const rows = visible(), arrow = k => (sort.key === k ? (sort.dir > 0 ? ' ↑' : ' ↓') : '');
  const th = (k, label, cls = '') => '<th class="' + cls + '"><button class="quiet" data-sort="' + esc(k) + '" style="all:unset;cursor:pointer">' + esc(label) + arrow(k) + '</button></th>';
  if (!data.systems.length) {
    $('table').innerHTML = '<p class="empty">No systems yet. ' + (canEdit(data.role) ? 'Import a report to add the first one.' : 'An editor adds them by importing reports.') + (data.role === 'admin' && !data.products.length ? ' First list the tracked products in Settings: software that matches none is dropped.' : '') + '</p>';
    return;
  }
  $('table').innerHTML = '<table class="reg"><thead><tr>' + th('name', 'System') + th('customer', 'Customer') + th('env', 'Environment') + data.products.map(p => th(p, p, 'prod')).join('') + th('import', 'Last import') + '</tr></thead><tbody>' +
    (rows.map((s, i) => '<tr class="open' + (s.archived ? ' archived' : '') + '" data-id="' + esc(s.id) + '" style="--i:' + i + '">' +
      '<td><button class="name">' + esc(s.name) + '</button>' + (s.archived ? ' <span class="tag">Archived</span>' : '') + '<small>' + s.servers + ' server' + (s.servers === 1 ? '' : 's') + '</small></td>' +
      '<td>' + esc(s.customer || '—') + '</td><td><span class="env ' + esc(s.environment) + '">' + esc(s.environment) + '</span></td>' +
      data.products.map(p => '<td class="prod">' + versionCell(s.products[p], markOf(s, p)) + '</td>').join('') +
      '<td><span class="stamp' + (isStale(s) ? ' stale' : '') + '">' + day(s.lastImport?.at) + '</span></td></tr>').join('') ||
      '<tr><td colspan="' + (data.products.length + 4) + '" class="empty">No system matches these filters.</td></tr>') +
    '</tbody></table>';
  document.querySelectorAll('[data-sort]').forEach(b => { b.onclick = () => { sort = { key: b.dataset.sort, dir: sort.key === b.dataset.sort ? -sort.dir : 1 }; renderTable(); }; });
  document.querySelectorAll('tr[data-id]').forEach(tr => { tr.onclick = () => go('/system/' + tr.dataset.id); });
}

function exportCsv() {
  const range = r => (!r ? '' : r[0] === r[1] ? r[0] : r[0] + ' – ' + r[1]);
  downloadCsv([['System', 'Customer', 'Environment', ...data.products, 'Servers', 'Last import', 'Archived'],
    ...visible().map(s => [s.name, s.customer, s.environment, ...data.products.map(p => range(s.products[p])), s.servers, s.lastImport?.at?.slice(0, 10) ?? '', s.archived ? 'yes' : ''])],
  'census-systems-' + new Date().toLocaleDateString('en-CA') + '.csv');
}

// ---------------- one system ----------------
function changeLine(c) {
  const who = '<b>' + esc(c.server) + '</b>' + (c.product ? ' · ' + esc(c.product) : '');
  if (c.kind === 'server-added') return '<li class="server-added">' + who + ' added</li>';
  if (c.kind === 'server-removed') return '<li class="server-removed">' + who + ' no longer reported</li>';
  if (c.kind === 'product-added') return '<li class="product-added">' + who + ' <code>' + esc(c.to) + '</code></li>';
  if (c.kind === 'product-removed') return '<li class="product-removed">' + who + ' <s>' + esc(c.from) + '</s></li>';
  return '<li class="version-changed' + (compareVersions(c.to, c.from) < 0 ? ' down' : '') + '">' + who + ' <code>' + esc(c.from) + '</code> → <code>' + esc(c.to) + '</code></li>';
}
const changeList = (changes, more = 0, shown = 12, unlisted = 'were not kept') =>
  '<ul class="changes">' + changes.slice(0, shown).map(changeLine).join('') + '</ul>' +
  (changes.length > shown ? '<details><summary>' + (changes.length - shown) + ' more change' + (changes.length - shown === 1 ? '' : 's') + '</summary><ul class="changes">' + changes.slice(shown).map(changeLine).join('') + '</ul></details>' : '') +
  (more ? '<p class="sub">' + more + ' further changes ' + unlisted + '.</p>' : '');
const how = imp => (imp.source === 'webtrigger' ? 'sent by the reporting tool' : 'upload by ' + esc(imp.byName)) + (imp.file ? ' · ' + esc(imp.file) : '');

async function showSystem(id) {
  const d = await call('system', { id }), s = d.system, edit = canEdit(d.role);
  $('settingsLink').hidden = d.role !== 'admin';
  data ??= { systems: [], products: d.products, profiles: d.profiles, staleDays: d.staleDays, role: d.role, behind: {} };
  data.profiles = d.profiles;
  // Tracked products first, in settings order; then any the report had under a name no longer tracked.
  const products = [...d.products, ...new Set(s.servers.flatMap(x => Object.keys(x.products)).filter(p => !d.products.includes(p)))];
  const newest = Object.fromEntries(products.map(p => [p, versionRange(s.servers.map(x => x.products[p]).filter(Boolean))?.[1]]));
  const cell = (p, v) => (!v ? '<span class="none">—</span>' : '<code class="v' + (compareVersions(versionRange([v])[1], newest[p]) < 0 ? ' mixed" title="Behind ' + esc(newest[p]) + ' on other servers' : '') + '">' + esc(v) + '</code>' + behindMark(d.behind[p]?.[versionRange([v])[0]]));
  const stale = ageDays(s.lastImport?.at) > d.staleDays;
  $('view').innerHTML =
    '<section class="hero"><div><div class="crumb"><button id="back">← Systems</button></div><h1>' + esc(s.name) + ' <span class="env ' + esc(s.environment) + '">' + esc(s.environment) + '</span>' + (s.archived ? ' <span class="tag">Archived</span>' : '') + '</h1></div>' +
    '<div class="row">' + (edit ? '<button id="editBtn">Edit details</button><button id="archiveBtn">' + (s.archived ? 'Restore' : 'Archive') + '</button><button class="primary" id="import">Import report</button>' : '') + '</div></section>' +
    '<section class="sheet"><dl class="facts">' +
      '<div><dt>Customer</dt><dd>' + esc(s.customer || '—') + '</dd></div><div><dt>Servers</dt><dd>' + s.servers.length + '</dd></div>' +
      '<div><dt>Last import</dt><dd><span class="stamp' + (stale ? ' stale' : '') + '">' + day(s.lastImport?.at) + '</span></dd></div>' +
      '<div><dt>From</dt><dd>' + (s.lastImport ? how(s.lastImport) : '—') + '</dd></div></dl>' +
      (s.notes ? '<p class="notes">' + esc(s.notes) + '</p>' : '') + '</section>' +
    '<section class="sheet"><div class="sheet-head"><div><h2>Servers</h2><p>As of the last report. Hatched versions are behind another server of the same system; a dot means a newer release has been out too long.</p></div></div><div class="scroll">' +
      (s.servers.length ? '<table class="reg"><thead><tr><th>Server</th><th>Site</th><th>OS</th>' + products.map(p => '<th class="prod">' + esc(p) + '</th>').join('') + '</tr></thead><tbody>' +
        s.servers.map((x, i) => '<tr style="--i:' + i + '"><td><code>' + esc(x.name) + '</code></td><td>' + esc(x.site || '—') + '</td><td>' + esc(x.os || '—') + '</td>' + products.map(p => '<td class="prod">' + cell(p, x.products[p]) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>' : '<p class="empty">No servers.</p>') + '</div></section>' +
    '<section class="sheet"><div class="sheet-head"><div><h2>History</h2><p>What each import changed, newest first.</p></div></div>' +
      (d.log.length ? '<ol class="history">' + d.log.map((e, i) => '<li style="--i:' + i + '"><h3>' + day(e.at) + '<span>' + how(e) + '</span></h3>' +
        (e.changes.length ? changeList(e.changes, e.more) : '<p class="sub">No changes: the report confirmed the inventory.</p>') + '</li>').join('') + '</ol>' : '<p class="empty">No imports yet.</p>') + '</section>';
  $('back').onclick = () => go('');
  if (edit) {
    $('import').onclick = () => importDialog(s.name);
    $('editBtn').onclick = () => editDialog(s);
    $('archiveBtn').onclick = () => archiveDialog(s);
  }
}

function editDialog(s) {
  modal('Edit ' + s.name, '<div class="form">' +
    '<label class="field">Customer<input id="customerIn" maxlength="100" value="' + esc(s.customer) + '"></label>' +
    '<label class="field">Environment<select id="envIn">' + options(ENVS, s.environment) + '</select></label>' +
    '<label class="field full">Notes<textarea id="notesIn" maxlength="500">' + esc(s.notes) + '</textarea><span class="hint">Servers and versions are not edited here: they come from the next report.</span></label></div>' +
    '<div class="actions"><button id="cancel">Cancel</button><button class="primary" id="save">Save</button></div>');
  $('cancel').onclick = closeModal;
  $('save').onclick = async () => {
    try {
      await call('saveAttributes', { id: s.id, customer: $('customerIn').value, environment: $('envIn').value, notes: $('notesIn').value });
      closeModal(); toast('Saved.'); route();
    } catch (e) { toast(e.message); }
  };
}

function archiveDialog(s) {
  modal((s.archived ? 'Restore ' : 'Archive ') + s.name, '<p>' + (s.archived
    ? 'The system returns to the list and the ticket panel.'
    : 'The system leaves the list (unless Archived is ticked). Its servers and history stay, and a later import still updates it. Systems are never deleted.') + '</p>' +
    '<div class="actions"><button id="cancel">Cancel</button><button class="primary" id="ok">' + (s.archived ? 'Restore' : 'Archive') + '</button></div>');
  $('cancel').onclick = closeModal;
  $('ok').onclick = async () => {
    try { await call('archive', { id: s.id, archived: !s.archived }); closeModal(); route(); } catch (e) { toast(e.message); }
  };
}

// ---------------- import: file + profile → preview → confirm ----------------
function importDialog(system) {
  const names = data.systems.map(s => s.name);
  modal('Import report', '<div class="form">' +
    '<label class="field full">Report file<input type="file" id="file" accept=".csv,text/csv,text/plain"><span class="hint">CSV from the reporting tool or an exported Excel sheet, up to 5 MB.</span></label>' +
    '<label class="field">Profile<select id="profile">' + options(data.profiles.map(p => [p, p])) + '</select><span class="hint">How the file’s columns are read; admins set profiles up in Settings.</span></label>' +
    '<label class="field">System<input id="system" list="systemNames" maxlength="100" value="' + esc(system) + '" placeholder="From the file"><datalist id="systemNames">' + options(names.map(n => [n, n])) + '</datalist><span class="hint">Exactly as in the Jira System field. Leave empty when the file has a system column.</span></label>' +
    '</div><div id="preview"></div><div class="actions"><span class="sub" id="status"></span><button id="cancel">Cancel</button><button class="primary" id="go">Preview</button></div>');
  $('cancel').onclick = closeModal;
  let csv = null, preview = null;
  const input = () => ({ csv, profile: $('profile').value, system: $('system').value.trim(), file: $('file').files[0]?.name ?? '' });
  // Any change to the inputs drops the preview: what is saved must be what was previewed.
  for (const id of ['file', 'profile', 'system']) $(id).addEventListener('input', () => { preview = null; $('preview').innerHTML = ''; $('go').textContent = 'Preview'; $('go').disabled = false; });
  $('go').onclick = async () => {
    $('go').disabled = true;
    try {
      if (!preview) {
        const f = $('file').files[0];
        if (!f) throw new Error('Choose a file.');
        if (f.size > MAX_BYTES) throw new Error('The file is larger than 5 MB.');
        $('status').textContent = 'Reading…';
        csv = await readFile(f);
        preview = await call('previewImport', input());
        renderPreview(preview);
        $('go').textContent = 'Save import';
      } else {
        $('status').textContent = 'Saving…';
        const create = [...document.querySelectorAll('[data-create]:checked')].map(c => c.dataset.create);
        const r = await call('importReport', { ...input(), create, base: Object.fromEntries(preview.systems.map(s => [s.name, s.rev])) });
        closeModal();
        toast('Imported ' + r.systems.map(s => s.name).join(', ') + ': ' + r.changes + ' change' + (r.changes === 1 ? '' : 's') + '.');
        const target = r.systems.length === 1 ? '/system/' + r.systems[0].id : '';
        path() === target ? route() : go(target);
      }
    } catch (e) {
      $('preview').insertAdjacentHTML('afterbegin', '<div class="callout bad">' + esc(e.message) + '</div>');
      if (e.code === 'stale') { preview = null; $('go').textContent = 'Preview'; }
    } finally {
      $('status').textContent = '';
      $('go').disabled = preview ? document.querySelectorAll('[data-create]:not(:checked)').length > 0 : false;
    }
  };
}

function renderPreview(p) {
  const fresh = p.systems.filter(s => !s.id);
  $('preview').innerHTML =
    '<div class="callout ok">Read ' + p.rows + ' rows with profile “' + esc(p.profile) + '”: ' + p.systems.map(s => '<b>' + esc(s.name) + '</b> ' + s.servers + ' servers, ' + s.changeCount + ' changes').join('; ') + '.</div>' +
    (fresh.length ? '<div class="callout">' + fresh.map(s => '<label class="check"><input type="checkbox" data-create="' + esc(s.name) + '"> Create the new system <b>' + esc(s.name) + '</b></label>').join('') + '<span class="sub">Not in the inventory yet. Check the name matches the Jira System field.</span></div>' : '') +
    (p.systems.some(s => s.archived) ? '<div class="callout">Archived systems in this file stay archived.</div>' : '') +
    (p.warnings.length ? '<div class="callout"><b>Warnings</b><ul>' + p.warnings.map(w => '<li>' + esc(w) + '</li>').join('') + '</ul></div>' : '') +
    p.systems.map(s => '<h3>' + esc(s.name) + '</h3>' + (s.changes.length ? changeList(s.changes, Math.max(0, s.changeCount - s.changes.length), 8, 'will be saved but are not listed here') : '<p class="sub">No changes.</p>')).join('') +
    (p.droppedCount ? '<h3>Not tracked, dropped (' + p.droppedCount + ')</h3><p class="sub">Software that matches no tracked product. If one of these should count, add it as a match name in Settings.</p><div class="drops">' + p.dropped.map(esc).join(' · ') + '</div>' : '');
  document.querySelectorAll('[data-create]').forEach(c => { c.onchange = () => { $('go').disabled = document.querySelectorAll('[data-create]:not(:checked)').length > 0; }; });
}

// ---------------- start ----------------
$('close').onclick = closeModal;
$('settingsLink').onclick = () => go('/settings');
$('systemsLink').onclick = () => go('');
(async () => {
if (import.meta.env.DEV) {
  const { localRole, setLocalRole, resetDemo } = await import('../common/local.js');
  $('roleBox').hidden = $('resetDemo').hidden = false;
  $('role').value = localRole();
  $('role').onchange = e => { setLocalRole(e.target.value); route(); };
  $('resetDemo').onclick = resetDemo;
  addEventListener('hashchange', route);
} else {
  history = await (await import('@forge/bridge')).view.createHistory();
  history.listen(route);
}
route();
})();

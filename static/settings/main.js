// Census settings (Jira admins): tracked products, import profiles, the System field, access, the web trigger, recent imports.
import { call, isLocal, openApp } from '../common/backend.js';
import { $, esc, options, modal, closeModal, toast, day, readFile } from '../common/ui.js';

const SHAPES = [['long', 'Long: one row per server and product'], ['wide', 'Wide: one row per server, one column per product']];
const DELIMS = [['auto', 'Detect (comma or semicolon)'], [',', 'Comma'], [';', 'Semicolon'], ['tab', 'Tab']];
const COLS = [['server', 'Server', true], ['product', 'Product', 'long'], ['version', 'Version', 'long'], ['system', 'System', false], ['site', 'Site', false], ['os', 'OS', false]];
let s, page, fields = [];

const listText = v => v.join(', ');
const textList = v => v.split(',').map(x => x.trim()).filter(Boolean);
const val = (root, name) => root.querySelector('[name="' + name + '"]').value;

/** The settings as currently typed on the page. */
function collect() {
  return {
    products: [...document.querySelectorAll('[data-product]')].map(r => ({ name: val(r, 'name'), match: val(r, 'match') })),
    profiles: [...document.querySelectorAll('[data-profile]')].map(r => ({
      name: val(r, 'name'), shape: val(r, 'shape'), delimiter: val(r, 'delimiter'), headerRow: Number(val(r, 'headerRow')),
      columns: Object.fromEntries(COLS.map(([c]) => [c, val(r, 'col-' + c)]))
    })),
    systemField: $('systemField').value, staleDays: Number($('staleDays').value),
    viewerGroups: textList($('viewerGroups').value), editorGroups: textList($('editorGroups').value)
  };
}

const section = (title, intro, body, tools = '') => '<section class="sheet"><div class="sheet-head"><div><h2>' + title + '</h2><p>' + intro + '</p></div><div class="row">' + tools + '</div></div><div class="content">' + body + '</div></section>';

function render() {
  const products = s.products.map((p, i) => '<tr data-product><td><input name="name" maxlength="60" value="' + esc(p.name) + '" aria-label="Product name"></td><td><input name="match" maxlength="400" value="' + esc(p.match) + '" placeholder="CompA Server*, CompA-Srv" aria-label="Match names"></td>' +
    '<td class="row"><button class="quiet" data-up="' + i + '" aria-label="Move up"' + (i ? '' : ' disabled') + '>↑</button><button class="quiet" data-down="' + i + '" aria-label="Move down"' + (i < s.products.length - 1 ? '' : ' disabled') + '>↓</button><button class="quiet danger" data-drop-product="' + i + '">Remove</button></td></tr>').join('');
  const profile = (p, i) => '<div class="sheet" data-profile style="box-shadow:none"><div class="content"><div class="form">' +
    '<label class="field">Name<input name="name" maxlength="60" value="' + esc(p.name) + '"></label>' +
    '<label class="field">Shape<select name="shape">' + options(SHAPES, p.shape) + '</select></label>' +
    '<label class="field">Delimiter<select name="delimiter">' + options(DELIMS, p.delimiter) + '</select></label>' +
    '<label class="field">Header row<input name="headerRow" type="number" min="1" max="50" value="' + p.headerRow + '"><span class="hint">Reports often start with a title.</span></label>' +
    COLS.map(([c, label, req]) => '<label class="field" data-col="' + c + '"' + (req === 'long' && p.shape === 'wide' ? ' hidden' : '') + '>' + label + ' column<input name="col-' + c + '" maxlength="100" value="' + esc(p.columns[c]) + '"><span class="hint">' +
      (req === true ? 'Required.' : req === 'long' ? 'Required for long files.' : c === 'system' ? 'Optional: then one file can hold several systems.' : 'Optional.') + '</span></label>').join('') +
    '</div><div class="actions"><button data-test="' + i + '">Test with a file…</button><button class="quiet danger" data-drop-profile="' + i + '"' + (s.profiles.length > 1 ? '' : ' disabled') + '>Remove profile</button></div></div></div>';
  const imports = page.imports.slice(0, 50).map(i => '<tr><td class="stamp">' + day(i.at) + ' ' + new Date(i.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) + '</td><td>' + (i.source === 'webtrigger' ? 'Web trigger' : 'Upload by ' + esc(i.byName)) + '</td><td>' + esc(i.systems.join(', ') || '—') + '</td><td>' + (i.ok ? esc(i.result) : '<span class="error">' + esc(i.error) + '</span>') + '</td></tr>').join('');

  $('view').innerHTML =
    '<section class="hero"><div><h1>Settings</h1><p>What Census tracks, how it reads reports, and who may see and import them. Only Jira administrators see this page.</p></div><div class="row"><button class="primary" id="save">Save settings</button></div></section>' +
    section('Tracked products', 'Only these are kept from a report; everything else is dropped and listed in the import preview. The order here is the column order everywhere.',
      (s.products.length ? '<table class="reg"><thead><tr><th>Product</th><th>Match names in the report (comma-separated, * = anything)</th><th></th></tr></thead><tbody>' + products + '</tbody></table>' : '<p class="empty">No tracked products: every import would drop all software.</p>'),
      '<button id="addProduct">Add product</button>') +
    section('Import profiles', 'How a report’s columns are read. Long files have a row per server and product; wide files (like the old Excel sheets) a row per server with a column per product. Headers match without regard to case.',
      s.profiles.map(profile).join(''), '<button id="addProfile">Add profile</button>') +
    section('Jira', 'The ticket panel reads this field and shows the inventory of the system it names. Its values must equal system names.',
      '<div class="form"><label class="field">System field<select id="systemField">' + options([['', 'Not chosen'], ...fields.map(f => [f.id, f.name + ' (' + f.id + ')'])], s.systemField) + '</select></label>' +
      '<div class="field">Check<button id="check" type="button">Compare options with systems</button><span class="hint">Lists field options with no system, and systems with no option.</span></div></div><div id="checkResult"></div>') +
    section('Access', 'Jira administrators can do everything. Group names as in Jira, comma-separated.',
      '<div class="form"><label class="field">Viewer groups<input id="viewerGroups" value="' + esc(listText(s.viewerGroups)) + '" placeholder="Everyone with Jira access"><span class="hint">Empty = everyone. Restrict it if server names are sensitive.</span></label>' +
      '<label class="field">Editor groups<input id="editorGroups" value="' + esc(listText(s.editorGroups)) + '" placeholder="inventory-editors"><span class="hint">Import reports, edit customer, environment and notes, archive.</span></label>' +
      '<label class="field">Stale after (days)<input id="staleDays" type="number" min="1" max="365" value="' + s.staleDays + '"><span class="hint">Older imports are marked: the data may be out of date.</span></label></div>') +
    section('Automatic import', 'The reporting tool can send each report itself. It needs this URL and a token. Profile defaults to the first one.',
      '<div class="form"><label class="field full">Web trigger URL<input readonly value="' + esc(page.triggerUrl || 'Available once the app is deployed') + '"></label></div>' +
      '<p>' + (page.hasToken ? 'A token is set. Regenerating it stops the old one at once.' : 'No token yet: automatic import is off.') + '</p><div id="token"></div>' +
      '<div class="actions" style="justify-content:flex-start"><button id="newToken">' + (page.hasToken ? 'Regenerate token' : 'Create token') + '</button></div>') +
    (page.empty ? section('Demo data', 'Try Census with four made-up systems and two imports. Replaces the tracked products and import profiles above; only works while the inventory is empty.', '<button id="demo">Load demo data</button>') : '') +
    section('Recent imports', 'The last 200 imports, also refused ones: the place to look when the tool stops sending.',
      imports ? '<div class="scroll"><table class="reg"><thead><tr><th>When</th><th>How</th><th>Systems</th><th>Result</th></tr></thead><tbody>' + imports + '</tbody></table></div>' : '<p class="empty">No imports yet.</p>');
  wire();
}

function wire() {
  const redraw = change => { s = { ...s, ...collect() }; change(); render(); };
  $('save').onclick = async () => {
    $('save').disabled = true;
    try { await call('saveSettings', { settings: collect() }); s = { ...s, ...collect() }; toast('Settings saved.'); } catch (e) { toast(e.message); } finally { $('save').disabled = false; }
  };
  $('addProduct').onclick = () => redraw(() => s.products.push({ name: '', match: '' }));
  $('addProfile').onclick = () => redraw(() => s.profiles.push({ name: 'Profile ' + (s.profiles.length + 1), shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: '', server: 'Server', product: 'Product', version: 'Version', site: '', os: '' } }));
  document.querySelectorAll('[data-drop-product]').forEach(b => { b.onclick = () => redraw(() => s.products.splice(+b.dataset.dropProduct, 1)); });
  document.querySelectorAll('[data-drop-profile]').forEach(b => { b.onclick = () => redraw(() => s.profiles.splice(+b.dataset.dropProfile, 1)); });
  const swap = (i, j) => redraw(() => { [s.products[i], s.products[j]] = [s.products[j], s.products[i]]; });
  document.querySelectorAll('[data-up]').forEach(b => { b.onclick = () => swap(+b.dataset.up, +b.dataset.up - 1); });
  document.querySelectorAll('[data-down]').forEach(b => { b.onclick = () => swap(+b.dataset.down, +b.dataset.down + 1); });
  document.querySelectorAll('[data-profile] [name=shape]').forEach(sel => { sel.onchange = () => sel.closest('[data-profile]').querySelectorAll('[data-col=product],[data-col=version]').forEach(f => { f.hidden = sel.value === 'wide'; }); });
  document.querySelectorAll('[data-test]').forEach(b => { b.onclick = () => testDialog(collect().profiles[+b.dataset.test]); });
  if ($('demo')) $('demo').onclick = async () => {
    $('demo').disabled = true;
    try { await call('loadDemo'); toast('Demo data loaded.'); await load(); } catch (e) { toast(e.message); $('demo').disabled = false; }
  };
  $('check').onclick = async () => {
    try {
      const r = await call('fieldCheck');
      const list = (title, items) => '<div class="callout' + (items.length ? '' : ' ok') + '"><b>' + title + '</b> ' + (items.length ? items.map(esc).join(', ') : 'none') + '</div>';
      $('checkResult').innerHTML = list('Field options with no system:', r.optionsWithoutSystem) + list('Systems with no field option:', r.systemsWithoutOption);
    } catch (e) { $('checkResult').innerHTML = '<div class="callout bad">' + esc(e.message) + '</div>'; }
  };
  $('newToken').onclick = async () => {
    try {
      const { token } = await call('newToken');
      page.hasToken = true;
      $('token').innerHTML = '<div class="callout ok"><b>Copy the token now: it is not shown again.</b><input readonly value="' + esc(token) + '" id="tokenValue" style="margin-top:8px;font-family:var(--mono)"></div>' +
        '<p class="sub">The tool sends:</p><pre class="drops">curl -X POST "' + esc(page.triggerUrl || '<url>') + '?system=Alpha&amp;profile=' + encodeURIComponent(s.profiles[0]?.name ?? '') + '" \\\n  -H "Authorization: Bearer ' + esc(token) + '" \\\n  --data-binary @report.csv</pre>';
      $('tokenValue').select();
      $('newToken').textContent = 'Regenerate token';
    } catch (e) { toast(e.message); }
  };
}

function testDialog(profile) {
  modal('Test “' + profile.name + '”', '<p>Reads a file with this profile as typed, saved or not. Nothing is stored.</p><div class="form">' +
    '<label class="field">Report file<input type="file" id="file" accept=".csv,text/csv,text/plain"></label>' +
    '<label class="field">System<input id="system" placeholder="When the file has no system column"></label></div><div id="result"></div>' +
    '<div class="actions"><button id="cancel">Close</button><button class="primary" id="go">Test</button></div>');
  $('cancel').onclick = closeModal;
  $('go').onclick = async () => {
    try {
      const f = $('file').files[0];
      if (!f) throw new Error('Choose a file.');
      const r = await call('testProfile', { csv: await readFile(f), profile, system: $('system').value });
      const products = [...new Set(r.systems.flatMap(x => x.servers.flatMap(sv => Object.keys(sv.products))))];
      $('result').innerHTML = '<div class="callout ok">' + r.rows + ' rows, ' + r.systems.length + ' system(s).</div>' +
        (r.warnings.length ? '<div class="callout"><ul>' + r.warnings.map(w => '<li>' + esc(w) + '</li>').join('') + '</ul></div>' : '') +
        r.systems.map(x => '<h3>' + esc(x.name) + ' <span class="sub">' + x.serverCount + ' servers' + (x.serverCount > x.servers.length ? ', first ' + x.servers.length + ' shown' : '') + '</span></h3><div class="scroll"><table class="reg"><thead><tr><th>Server</th><th>Site</th><th>OS</th>' + products.map(p => '<th class="prod">' + esc(p) + '</th>').join('') + '</tr></thead><tbody>' +
          x.servers.map(sv => '<tr><td><code>' + esc(sv.name) + '</code></td><td>' + esc(sv.site) + '</td><td>' + esc(sv.os) + '</td>' + products.map(p => '<td class="prod">' + (sv.products[p] ? '<code class="v">' + esc(sv.products[p]) + '</code>' : '<span class="none">—</span>') + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>').join('') +
        (r.droppedCount ? '<h3>Dropped (' + r.droppedCount + ')</h3><div class="drops">' + r.dropped.map(esc).join(' · ') + '</div>' : '');
    } catch (e) { $('result').innerHTML = '<div class="callout bad">' + esc(e.message) + '</div>'; }
  };
}

async function load() {
  try {
    [page, { fields }] = await Promise.all([call('getSettings'), call('jiraFields')]);
    s = page.settings;
    render();
  } catch (e) { $('view').innerHTML = '<section class="hero"><div><h1>Settings</h1><p class="error">' + esc(e.message) + '</p></div></section>'; }
}

$('close').onclick = closeModal;
$('appLink').onclick = () => openApp('');
(async () => {
  if (import.meta.env.DEV) {
    const { localRole, setLocalRole, resetDemo } = await import('../common/local.js');
    $('roleBox').hidden = $('resetDemo').hidden = false;
    $('role').value = localRole();
    $('role').onchange = e => { setLocalRole(e.target.value); load(); };
    $('resetDemo').onclick = resetDemo;
  }
  load();
})();

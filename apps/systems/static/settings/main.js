// Delivery Hub Systems settings (Jira admins and app managers): tracked products, import profiles, the System field, access, the web trigger, recent imports.
import { call, openApp } from '../common/backend.js';
import { $, esc, options, modal, closeModal, toast, day, readFile, LEVEL_NAMES } from '../common/ui.js';
import { requestTemplates } from './templates.js';
import { MAX_BYTES } from '../../src/shared/import.js';

const SHAPES = [['long', 'Long: one row per server and product'], ['wide', 'Wide: one row per server, one column per product']];
const DELIMS = [['auto', 'Detect (comma or semicolon)'], [',', 'Comma'], [';', 'Semicolon'], ['tab', 'Tab']];
const COLS = [['server', 'Server', true], ['product', 'Product', 'long'], ['version', 'Version', 'long'], ['system', 'System', false], ['site', 'Site', false], ['os', 'OS', false]];
const MARKS = [['off', 'Off'], ['notice', 'Notice (ring)'], ['warn', 'Warning (amber)'], ['alert', 'Critical (rust)']];
const EXAMPLES = { release: '3.8 → 3.9', sp: '3.8.3 → 3.8.4', hotfix: '3.8.3.567 → 3.8.3.570', cu: '3.8.3.567 → 3.8.3.567 CU9' };
let s, page, fields = [], template = 'releases';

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
    behind: Object.fromEntries([...document.querySelectorAll('[data-level]')].map(r => [r.dataset.level, { mark: val(r, 'mark'), days: Number(val(r, 'days')) }])),
    systemField: $('systemField').value, staleDays: Number($('staleDays').value),
    viewerGroups: textList($('viewerGroups').value), editorGroups: textList($('editorGroups').value),
    managers: textList($('managers').value), managerGroups: textList($('managerGroups').value)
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
  const rules = Object.entries(LEVEL_NAMES).map(([l, name]) => '<tr data-level="' + l + '"><td>' + name + '</td><td><code class="v">' + esc(EXAMPLES[l]) + '</code></td>' +
    '<td><select name="mark" aria-label="Mark for ' + name + '">' + options(MARKS, s.behind[l].mark) + '</select></td><td><input name="days" type="number" min="0" max="3650" value="' + s.behind[l].days + '" aria-label="Days for ' + name + '" style="width:110px"></td></tr>').join('');
  const stored = Object.entries(page.releases.products);
  const imports = page.imports.slice(0, 50).map(i => '<tr><td class="stamp">' + day(i.at) + ' ' + new Date(i.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) + '</td><td>' + (i.source === 'webtrigger' ? 'Web trigger' : 'Upload by ' + esc(i.byName)) + '</td><td>' + esc(i.systems.join(', ') || '—') + '</td><td>' + (i.ok ? esc(i.result) : '<span class="error">' + esc(i.error) + '</span>') + '</td></tr>').join('');

  $('view').innerHTML =
    '<section class="hero"><div><h1>Settings</h1><p>What Delivery Hub Systems tracks, how it reads reports, and who may see and import them. Only Jira administrators and app managers can open it.</p></div><div class="row"><button class="primary" id="save">Save settings</button></div></section>' +
    section('Tracked products', 'Only these are kept from a report; everything else is dropped and listed in the import preview. The order here is the column order everywhere.',
      (s.products.length ? '<table class="reg"><thead><tr><th>Product</th><th>Match names in the report (comma-separated, * = anything)</th><th></th></tr></thead><tbody>' + products + '</tbody></table>' : '<p class="empty">No tracked products: every import would drop all software.</p>'),
      '<button id="addProduct">Add product</button>') +
    section('Releases', 'Released versions per product, sent from JFrog to the web trigger with <code>?releases=1</code> or uploaded here. A system is marked when a release newer than its lowest installed version has been out at least the days below; the first part of the version that differs decides the kind. CU, SP and other text after the numbers count as updates after the release; alpha, beta and rc as before it.',
      '<div class="scroll"><table class="reg"><thead><tr><th>Kind of newer release</th><th>Example</th><th>Mark</th><th>After days</th></tr></thead><tbody>' + rules + '</tbody></table></div>' +
      (stored.length ? '<p class="sub">Stored, updated ' + day(page.releases.updated) + ': ' + stored.map(([p, r]) => esc(p) + ' — ' + r.count + ' versions, newest <code class="v">' + esc(r.newest?.version) + '</code> ' + day(r.newest?.at, 'UTC')).join(' · ') + '</p>' : '<p class="empty">No release list yet: nothing is marked.</p>'),
      '<button id="uploadReleases">Upload release list…</button>') +
    section('Import profiles', 'How a report’s columns are read. Long files have a row per server and product; wide files (like the old Excel sheets) a row per server with a column per product. Headers match without regard to case.',
      s.profiles.map(profile).join(''), '<button id="addProfile">Add profile</button>') +
    section('Jira', 'The ticket panel reads this field and shows the inventory of the system it names. Its values must equal system names.',
      '<div class="form"><label class="field">System field<select id="systemField">' + options([['', 'Not chosen'], ...fields.map(f => [f.id, f.name + ' (' + f.id + ')'])], s.systemField) + '</select></label>' +
      '<div class="field">Check<button id="check" type="button">Compare options with systems</button><span class="hint">Lists field options with no system, and systems with no option.</span></div></div><div id="checkResult"></div>') +
    section('Access', 'Jira administrators and app managers can do everything, including these settings. Group names as in Jira, comma-separated.',
      '<div class="form"><label class="field">Viewer groups<input id="viewerGroups" value="' + esc(listText(s.viewerGroups)) + '" placeholder="Everyone with Jira access"><span class="hint">Empty = everyone. Restrict it if server names are sensitive.</span></label>' +
      '<label class="field">Editor groups<input id="editorGroups" value="' + esc(listText(s.editorGroups)) + '" placeholder="inventory-editors"><span class="hint">Import reports, edit customer, environment and notes, archive.</span></label>' +
      '<label class="field">App manager groups<input id="managerGroups" value="' + esc(listText(s.managerGroups)) + '" placeholder="Only Jira administrators"><span class="hint">Same rights as a Jira administrator in this app. They open settings from Delivery Hub Systems.</span></label>' +
      '<label class="field">App managers (people)<input id="managers" value="' + esc(listText(s.managers)) + '" placeholder="Jira account ids, comma-separated"><span class="hint">The account id is the last part of the address of the person’s Jira profile.' + (s.managers.length ? ' Listed: ' + esc(s.managers.map(id => page.managerNames[id] ?? id).join(', ')) + '.' : '') + '</span></label>' +
      '<label class="field">Stale after (days)<input id="staleDays" type="number" min="1" max="365" value="' + s.staleDays + '"><span class="hint">Older imports are marked: the data may be out of date.</span></label></div>') +
    section('Automatic import', 'The reporting tool can send each report itself, and a JFrog job the release list (add <code>?releases=1</code>). Both need this URL and a token. Profile defaults to the first one.',
      '<div class="form"><label class="field full">Web trigger URL<input readonly value="' + esc(page.triggerUrl || 'Available once the app is deployed') + '"></label></div>' +
      '<p>' + (page.hasToken ? 'A token is set. Regenerating it stops the old one at once.' : 'No token yet: automatic import is off.') + '</p><div id="token"></div>' +
      '<div class="actions" style="justify-content:flex-start"><button id="newToken">' + (page.hasToken ? 'Regenerate token' : 'Create token') + '</button></div>' +
      '<h3>Request templates</h3><p class="sub">Start a new sender from one of these, with curl or PowerShell: put the token in place of &lt;token&gt; and send the CSV as the body. The sample body has the columns the profile reads, as saved.</p>' +
      '<div class="form"><label class="field">Template<select id="template">' + options(templates().map(t => [t.key, t.label]), template) + '</select></label></div><div id="templateView"></div>') +
    (page.empty ? section('Demo data', 'Try Delivery Hub Systems with four made-up systems and two imports. Replaces the tracked products and import profiles above; only works while the inventory is empty.', '<button id="demo">Load demo data</button>') : '') +
    section('Recent imports', 'The last 200 imports, also refused ones: the place to look when the tool stops sending.',
      imports ? '<div class="scroll"><table class="reg"><thead><tr><th>When</th><th>How</th><th>Systems</th><th>Result</th></tr></thead><tbody>' + imports + '</tbody></table></div>' : '<p class="empty">No imports yet.</p>');
  wire();
}

function wire() {
  const redraw = change => { s = { ...s, ...collect() }; change(); render(); };
  $('save').onclick = async () => {
    $('save').disabled = true;
    try { await call('saveSettings', { settings: collect() }); s = { ...s, ...collect() }; page.settings = s; $('template').innerHTML = options(templates().map(t => [t.key, t.label]), template); showTemplate(); toast('Settings saved.'); } catch (e) { toast(e.message); } finally { $('save').disabled = false; }
  };
  $('uploadReleases').onclick = releasesDialog;
  $('template').onchange = e => { template = e.target.value; showTemplate(); };
  showTemplate();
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
      $('token').innerHTML = '<div class="callout ok"><b>Copy the token now: it is not shown again.</b> It goes in place of &lt;token&gt; in the request templates below.<input readonly value="' + esc(token) + '" id="tokenValue" style="margin-top:8px;font-family:var(--mono)"></div>';
      $('tokenValue').select();
      $('newToken').textContent = 'Regenerate token';
    } catch (e) { toast(e.message); }
  };
}

// Templates follow the saved settings (what the web trigger will use), not unsaved typing.
const templates = () => requestTemplates(page.settings.profiles, page.settings.products, page.triggerUrl || undefined);

function showTemplate() {
  const t = templates().find(x => x.key === template) ?? templates().at(-1);
  const block = (key, title) => '<div class="sheet-head" style="padding:12px 0 6px"><b>' + esc(title) + '</b><button data-copy="' + key + '">Copy</button></div><pre class="drops">' + esc(t[key]) + '</pre>';
  $('templateView').innerHTML = block('curl', 'Request: curl') + block('powershell', 'Request: PowerShell') + block('body', 'Body: ' + t.file) + guide(t);
  document.querySelectorAll('[data-copy]').forEach(b => {
    // The Jira frame may block the clipboard; then the text is still there to select.
    b.onclick = () => Promise.resolve().then(() => navigator.clipboard.writeText(t[b.dataset.copy])).then(() => toast('Copied.'), () => toast('Copying is blocked here: select the text and copy it.'));
  });
}

/** Step by step from template to a scheduled sender; the middle steps follow the chosen template. */
function guide(t) {
  const releases = t.key === 'releases';
  const steps = [
    '<b>Get a token.</b> Use <i>Create token</i> above and copy it: it is shown once. Keep it where the sender runs (the CI secret store, or the scheduled task’s account), not in a shared script.',
    releases
      ? '<b>Make the release list.</b> One row per released version, with the columns shown in <i>Body</i>: Product (a tracked product’s name or one of its match names), Version (as the reports write it, e.g. <code>3.8.3.567 CU8</code>) and Released (JFrog’s <i>created</i> date). Artifactory lists artifacts with their dates through an AQL search: <code>POST /artifactory/api/search/aql</code> with <code>items.find({"repo":"&lt;releases repo&gt;"}).include("path","name","created")</code>; turn each path and name into Product and Version. Save it as <code>releases.csv</code>.'
      : '<b>Make the report.</b> Export it from the reporting tool with the columns shown in <i>Body</i> (as set in this profile; extra columns are ignored) and save it as <code>report.csv</code>, UTF-8.' + (t.curl.includes('system=') ? ' In the request, replace <code>Alpha</code> with the system’s name exactly as in Delivery Hub Systems.' : '') + ' Only systems already in Delivery Hub Systems are accepted: import a new system’s first report in Jira.',
    '<b>Send it.</b> Copy the curl request (Linux, macOS, Git Bash) or the PowerShell one (Windows), put the token in place of <code>&lt;token&gt;</code> and run it in the folder that holds <code>' + esc(t.file) + '</code>.',
    '<b>Windows PowerShell 5.1 only:</b> check the version with <code>$PSVersionTable.PSVersion</code>. On 5.x, if the request fails with “The underlying connection was closed”, the server tried an old TLS version that Atlassian refuses. Put <code>[Net.ServicePointManager]::SecurityProtocol = \'Tls12\'</code> on the line before the request. PowerShell 7 does not need it.',
    '<b>Read the answer.</b> <code>{"ok":true}</code>: stored. <i>Refused</i> (400): the reason is under <i>Recent imports</i> below. 401: wrong or old token. 409: busy with another import, send again.',
    '<b>Run it on a schedule.</b> Windows: save the PowerShell lines as a <code>.ps1</code> file and add a Task Scheduler task that runs <code>powershell -ExecutionPolicy Bypass -File send.ps1</code>. Linux: a cron entry or a nightly CI job running the curl line.' + (releases ? ' Nightly is enough: marks count in days.' : '')
  ];
  return '<details class="guide"><summary>How to set up a sender</summary><ol>' + steps.map(x => '<li>' + x + '</li>').join('') + '</ol></details>';
}

function releasesDialog() {
  modal('Upload release list', '<p>A CSV with the columns Product, Version and Released (a YYYY-MM-DD date or ISO time, such as JFrog’s <i>created</i>). Products in the file replace their stored versions; others keep theirs. The newest 150 versions per product are kept.</p>' +
    '<div class="form"><label class="field full">Release list<input type="file" id="file" accept=".csv,text/csv,text/plain"></label></div><div id="result"></div>' +
    '<div class="actions"><button id="cancel">Close</button><button class="primary" id="go">Upload</button></div>');
  $('cancel').onclick = closeModal;
  $('go').onclick = async () => {
    $('go').disabled = true;
    try {
      const f = $('file').files[0];
      if (!f) throw new Error('Choose a file.');
      if (f.size > MAX_BYTES) throw new Error('The file is larger than 5 MB.');
      const r = await call('importReleases', { csv: await readFile(f), file: f.name });
      closeModal();
      toast('Stored ' + r.versions + ' versions of ' + r.products.join(', ') + (r.unknown.length ? '. Not tracked: ' + r.unknown.slice(0, 5).join(', ') : '') + '.');
      // Keep what is typed on the page; only the release summary and the imports list change.
      const fresh = await call('getSettings');
      s = { ...s, ...collect() }; page = { ...page, releases: fresh.releases, imports: fresh.imports };
      render();
    } catch (e) { $('result').innerHTML = '<div class="callout bad">' + esc(e.message) + '</div>'; } finally { if ($('go')) $('go').disabled = false; }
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

// Inside the global page (/settings, for app managers) that page's frame and router drive load(); on its own (Jira admin page) this wires its frame.
if ($('appLink')) {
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
}
export { load };

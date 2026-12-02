import { describe, it, expect } from 'vitest';
import { parseCsv, sniffDelimiter, csvLine } from '../src/shared/csv.js';
import { compareVersions, versionRange, changeLevel, isPreRelease } from '../src/shared/version.js';
import { readReleases, behind } from '../src/shared/releases.js';
import { readReport, diffServers, productMatcher } from '../src/shared/import.js';
import { validateSettings, defaultSettings, slug } from '../src/shared/validate.js';
import { createService, fieldValues } from '../src/service.js';
import { requestTemplates } from '../static/settings/templates.js';
import * as demo from '../src/shared/demo.js';

const memoryStore = () => {
  const m = new Map();
  return { m, get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), claim: async k => (m.has(k) ? false : (m.set(k, 1), true)),
    list: async prefix => [...m].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v)) };
};
const PRODUCTS = [{ name: 'Component A', match: 'CompA Server*, CompA-Srv' }, { name: 'Component B', match: '' }];
const LONG = { name: 'Tool', shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: '', server: 'Server', product: 'Product', version: 'Version', site: 'Site', os: '' } };

describe('csv', () => {
  it('reads quotes, doubled quotes, line breaks and a BOM', () => {
    expect(parseCsv('\uFEFFa,"b,1","say ""hi""","two\r\nlines"\r\nx,y,,z\n')).toEqual([['a', 'b,1', 'say "hi"', 'two\r\nlines'], ['x', 'y', '', 'z']]);
  });
  it('finds the delimiter on the header row', () => {
    expect(sniffDelimiter('Title only\nServer;Product;"a,b"\n', 2)).toBe(';');
    expect(sniffDelimiter('Server,Product\n')).toBe(',');
  });
  it('writes Excel-safe lines', () => {
    expect(csvLine(['a', 'b,c', '=1+1', 'x"y'])).toBe('a,"b,c",\'=1+1,"x""y"');
  });
});

describe('versions', () => {
  const lt = (a, b) => expect(compareVersions(a, b), a + ' < ' + b).toBe(-1);
  it('compares parts as numbers, missing parts as 0, pre-releases before releases', () => {
    lt('4.9', '4.10');
    expect(compareVersions('4.2', '4.2.0')).toBe(0);
    lt('4.2.0-rc1', '4.2.0');
    lt('4.2.0-rc1', '4.2.0-rc2');
    lt('4.2.0-beta', '4.2.0-rc1');
    lt('1.0', '1.0.1');
    expect(compareVersions('n/a', 'unknown')).toBeLessThan(0);
    lt('1.1.1', '1.1.1b'); // a letter on its own is a patch (OpenSSL), not a pre-release
    expect(isPreRelease('1.1.1b')).toBe(false);
  });
  it('takes the range across servers and doubled cells', () => {
    expect(versionRange(['4.3.0', '4.2.1 / 4.10', '4.2.1'])).toEqual(['4.2.1', '4.10']);
    expect(versionRange([])).toBeNull();
  });
  it('puts updates (CU, SP, 8u202) after the release they update', () => {
    lt('3.8.3.567', '3.8.3.567 CU8');
    lt('3.8.3.567 CU8', '3.8.3.567 CU10');
    lt('3.8.3.567 CU8', '3.8.3.568');
    lt('3.8.3', '3.8.3.567');
    lt('8', '8u202');
    lt('4.2.0-rc1', '4.2.0 CU1');
    lt('4.2.0-rc1', '4.2.0.0 CU1');
  });
  it('names the kind of step between versions', () => {
    expect(['3.9', '3.8.4', '3.8.3.570', '3.8.3.567 CU9', '3.8.3.567.2'].map(v => changeLevel('3.8.3.567', v))).toEqual(['release', 'sp', 'hotfix', 'cu', 'hotfix']);
    expect(changeLevel('3.8', '3.8.3')).toBe('sp');
    expect(changeLevel('3.8.3.567 CU8', '3.8.3.567 CU9')).toBe('cu');
    expect(changeLevel('5.2.0-rc2', '5.2.0')).toBe('release');
    expect(changeLevel('5.2.0-rc1', '5.2.0-rc2')).toBe('release');
    expect(changeLevel('3.8', '3.8.0')).toBeNull();
    expect([changeLevel('5.0 SP1', '5.0 SP2'), changeLevel('5.0', '5.0 SP1'), changeLevel('5.0 SP1', '5.0 SP1 CU1'), changeLevel('8', '8u202')]).toEqual(['sp', 'sp', 'cu', 'cu']);
  });
  it('ignores a prefix before the first digit', () => {
    expect(compareVersions('v5.2.0', '5.1.3')).toBe(1);
    expect(compareVersions('v5.1.3', '5.1.3')).toBe(0);
    expect(changeLevel('5.1.3', 'v5.1.3')).toBeNull();
    expect(compareVersions('n/a', 'v1')).not.toBe(0);
  });
});

describe('releases', () => {
  const DAY = 86400000, now = Date.parse('2026-11-28T12:00:00Z'), ago = d => new Date(now - d * DAY).toISOString();
  const RULES = defaultSettings().behind;
  it('reads a release list: tracked products only, earliest date per version, newest first', () => {
    const r = readReleases('version;RELEASED;Product\n4.2;2026-01-05;CompA Server x64\n4.10;2026-03-01T10:00:00Z;Component A\n4.2;2026-01-02;Component A\n1.0;2026-01-01;Other\n4.3;not a date;Component A\n', PRODUCTS);
    expect(r.products).toEqual({ 'Component A': [{ version: '4.10', at: '2026-03-01T10:00:00.000Z' }, { version: '4.2', at: '2026-01-02T00:00:00.000Z' }] });
    expect([r.unknown, r.skipped]).toEqual([['Other'], 1]);
    expect(() => readReleases('Product,Version\nComponent A,1\n', PRODUCTS)).toThrow(/"released"/);
    expect(() => readReleases('Product,Version,Released\nOther,1,2026-01-01\n', PRODUCTS)).toThrow(/No row names a tracked product \(found: Other\)/);
    expect(readReleases('Product,Version,Released\n' + Array.from({ length: 70 }, (_, i) => 'Component A,1.' + i + ',2026-01-01\n').join(''), PRODUCTS).products['Component A']).toHaveLength(60);
  });
  it('reads release dates as YYYY-MM-DD only, and names the rows it skips', () => {
    expect(() => readReleases('Product;Version;Released\nComponent A;5.2.0;15.01.2026\n', PRODUCTS)).toThrow(/YYYY-MM-DD.*Component A 5\.2\.0 \(15\.01\.2026\)/);
    const r = readReleases('Product,Version,Released\nComponent A,4.2,01/02/2026\nComponent A,4.3,2026-02-01T09:30:00.123+01:00\n', PRODUCTS);
    expect([r.products['Component A'], r.skipped]).toEqual([[{ version: '4.3', at: '2026-02-01T08:30:00.123Z' }], 1]); // not read as 2 January
  });
  it('marks by the most serious rule a newer release breaks', () => {
    const list = [{ version: '3.9', at: ago(200) }, { version: '3.8.4', at: ago(60) }, { version: '3.8.3.567 CU9', at: ago(10) }, { version: '3.8.3.567 CU8', at: ago(40) }];
    expect(behind('3.8.3.567', list, RULES, now)).toEqual({ mark: 'alert', level: 'cu', version: '3.8.3.567 CU8', days: 40 });
    expect(behind('3.8.3.567 CU9', list, RULES, now)).toEqual({ mark: 'notice', level: 'release', version: '3.9', days: 200 });
    expect(behind('3.8.3.567', list, { ...RULES, cu: { mark: 'off', days: 0 }, release: { mark: 'notice', days: 365 } }, now)).toBeNull();
    expect(behind('3.9', list, RULES, now)).toBeNull();
  });
  it('does not mark a system behind a pre-release', () => {
    expect(behind('5.2.0', [{ version: '5.2.1-rc1', at: ago(100) }, { version: '5.3.0-beta', at: ago(400) }], RULES, now)).toBeNull();
  });
});

describe('import', () => {
  it('matches products by name and wildcard, case-insensitive', () => {
    const m = productMatcher(PRODUCTS);
    expect(m('compa server 2019')).toBe('Component A');
    expect(m('CompA-Srv')).toBe('Component A');
    expect(m('Component B')).toBe('Component B');
    expect(m('Notepad')).toBeNull();
  });
  it('reads a long report: groups by server, drops untracked software, flags doubles', () => {
    const csv = 'Server;Product;Version;Site\nSRV-2;CompA Server x64;4.2.0;Primary\nSRV-1;Component B;3.8;Backup\nSRV-1;Notepad;8\nSRV-1;Component B;3.9\n;Component B;1\n';
    const r = readReport(csv, LONG, PRODUCTS, 'Alpha');
    expect(r.rows).toBe(5);
    expect(r.dropped).toEqual(['Notepad']);
    expect(r.systems).toEqual([{ name: 'Alpha', servers: [
      { name: 'SRV-1', site: 'Backup', os: '', products: { 'Component B': '3.8 / 3.9' } },
      { name: 'SRV-2', site: 'Primary', os: '', products: { 'Component A': '4.2.0' } }
    ] }]);
    expect(r.warnings.join(' ')).toMatch(/1 row.*skipped.*Found twice.*SRV-1: Component B 3\.8 \/ 3\.9/);
  });
  it('reads a wide report with a title row and a system column', () => {
    const profile = { ...LONG, shape: 'wide', headerRow: 2, columns: { system: 'System', server: 'Host', site: '', os: 'OS' } };
    const csv = 'Inventory export 2026\nSystem,Host,OS,CompA Server,Component B,Paint\nAlpha,A1,Linux,4.1,3.8,1.0\nBravo,B1,,4.2,,\n';
    const r = readReport(csv, profile, PRODUCTS);
    expect(r.systems.map(s => s.name)).toEqual(['Alpha', 'Bravo']);
    expect(r.systems[0].servers[0]).toEqual({ name: 'A1', site: '', os: 'Linux', products: { 'Component A': '4.1', 'Component B': '3.8' } });
    expect(r.systems[1].servers[0].products).toEqual({ 'Component A': '4.2' });
    expect(r.dropped).toEqual(['Paint']);
  });
  it('reads one system written in different case as one system', () => {
    const profile = { ...LONG, columns: { ...LONG.columns, system: 'System' } };
    const r = readReport('System,Server,Product,Version\nAlpha,S1,Component B,1\nALPHA,S2,Component B,1\n', profile, PRODUCTS);
    expect(r.systems.map(s => [s.name, s.servers.length])).toEqual([['Alpha', 2]]);
  });
  it('refuses a missing required column, naming the headers found', () => {
    expect(() => readReport('Host,Product,Version\n', LONG, PRODUCTS, 'Alpha')).toThrow(/"Server" \(server\).*Headers found: Host, Product, Version/);
    expect(() => readReport('Server,Product,Version\n', LONG, PRODUCTS, '')).toThrow(/Choose the system/);
  });
  it('diffs snapshots into change records', () => {
    const before = [{ name: 'S1', products: { A: '1.0', B: '2.0' } }, { name: 'S2', products: {} }];
    const after = [{ name: 'S1', products: { A: '1.1', C: '3.0' } }, { name: 'S3', products: { A: '1.0' } }];
    expect(diffServers(before, after)).toEqual([
      { kind: 'version-changed', server: 'S1', product: 'A', from: '1.0', to: '1.1' },
      { kind: 'product-removed', server: 'S1', product: 'B', from: '2.0' },
      { kind: 'product-added', server: 'S1', product: 'C', to: '3.0' },
      { kind: 'server-added', server: 'S3' },
      { kind: 'product-added', server: 'S3', product: 'A', to: '1.0' },
      { kind: 'server-removed', server: 'S2' }
    ]);
    expect(diffServers(after, after)).toEqual([]);
  });
  it('matches server names without case, in a report and against the last one', () => {
    const r = readReport('Server;Product;Version\nALP-APP-01;Component B;3.8\nalp-app-01;CompA-Srv;4.2\n', LONG, PRODUCTS, 'Alpha');
    expect(r.systems[0].servers).toEqual([{ name: 'ALP-APP-01', site: '', os: '', products: { 'Component B': '3.8', 'Component A': '4.2' } }]);
    expect(diffServers([{ name: 'ALP-APP-01', products: { A: '1.0' } }], [{ name: 'alp-app-01', products: { A: '1.0' } }])).toEqual([]);
  });
});

describe('validation', () => {
  it('rebuilds settings and keeps the stored token hash', () => {
    const s = validateSettings({ ...defaultSettings(), products: PRODUCTS, tokenHash: 'evil', viewerGroups: [' ops ', 'ops'], staleDays: 30 }, { tokenHash: 'abc' });
    expect(s.tokenHash).toBe('abc');
    expect(s.viewerGroups).toEqual(['ops']);
    expect(() => validateSettings({ ...defaultSettings(), products: [PRODUCTS[0], { name: 'component a' }] })).toThrow(/Two products/);
    expect(() => validateSettings({ ...defaultSettings(), systemField: 'summary' })).toThrow(/custom field/);
    expect(s.behind).toEqual(defaultSettings().behind);
    expect(() => validateSettings({ ...defaultSettings(), behind: { cu: { mark: 'loud', days: 1 } } })).toThrow(/mark/);
    expect(() => validateSettings({ ...defaultSettings(), behind: { cu: { mark: 'alert', days: 1.5 } } })).toThrow(/days/);
  });
  it('checks app managers: account ids and group names, at most 50 each', () => {
    const s = validateSettings({ ...defaultSettings(), managers: [' 557058:f58131cb-b67d ', '557058:f58131cb-b67d', ''], managerGroups: ['leads'] });
    expect([s.managers, s.managerGroups]).toEqual([['557058:f58131cb-b67d'], ['leads']]);
    expect(validateSettings({ ...defaultSettings() }).managers).toEqual([]);
    expect(() => validateSettings({ ...defaultSettings(), managers: ['Ana Novak'] })).toThrow(/not a Jira account id/);
    expect(() => validateSettings({ ...defaultSettings(), managers: [{ id: 'x' }] })).toThrow(/not a Jira account id/);
    expect(() => validateSettings({ ...defaultSettings(), managers: 'u1' })).toThrow(/must be a list/);
    expect(() => validateSettings({ ...defaultSettings(), managers: Array.from({ length: 51 }, (_, i) => 'u' + i) })).toThrow(/At most 50/);
    expect(() => validateSettings({ ...defaultSettings(), managerGroups: ['x'.repeat(101)] })).toThrow(/at most 100/);
  });
  it('makes stable ids and reads Jira field values', () => {
    expect(slug('Alpha Prod (EU)')).toBe('alpha-prod-eu');
    expect(fieldValues({ value: 'Alpha' })).toEqual(['Alpha']);
    expect(fieldValues([{ value: 'A' }, { value: 'B', child: { value: 'x' } }])).toEqual(['A', 'B']);
    expect(fieldValues(null)).toEqual([]);
  });
});

describe('service', () => {
  const setup = async ({ groups = [], admin = false } = {}) => {
    const store = memoryStore();
    await store.set('settings', { ...defaultSettings(), products: PRODUCTS, profiles: [LONG], editorGroups: ['editors'], systemField: 'customfield_1' });
    const jira = { names: async () => ({ u1: 'Ana' }), issueField: async () => ({ value: 'alpha' }), triggerUrl: async () => 'https://x' };
    const service = createService({ store, jira });
    const as = (g = groups, a = admin) => ({ accountId: 'u1', isAdmin: async () => a, groups: async () => g, issueKey: 'OPS-1' });
    return { store, service, as, call: (name, payload, ctx = as()) => service.handle(name, ctx, payload) };
  };
  const CSV1 = 'Server,Product,Version\nSRV-1,Component A,4.2.0\nSRV-2,Component A,4.3.0\nSRV-2,Component B,3.8\n';

  it('checks roles on every call', async () => {
    const { call, as, store } = await setup();
    expect((await call('boot')).role).toBe('viewer');
    expect((await call('previewImport', { csv: CSV1, system: 'Alpha' })).code).toBe('forbidden');
    expect((await call('getSettings', {}, as(['editors']))).code).toBe('forbidden');
    expect((await call('getSettings', {}, as([], true))).settings.tokenHash).toBeUndefined();
    await store.set('settings', { ...(await store.get('settings')), viewerGroups: ['viewers'] });
    expect((await call('boot')).code).toBe('forbidden');
  });

  it('gives app managers, by account id or by group, the rights of a Jira admin', async () => {
    const { call, as, store } = await setup();
    const saved = () => store.get('settings');
    const edit = (ctx, change) => call('getSettings', {}, ctx).then(r => r.settings && call('saveSettings', { settings: { ...r.settings, ...change } }, ctx));
    expect(await edit(as([], true), { managers: ['u1'], managerGroups: ['leads'] })).toEqual({ ok: true });
    expect((await call('getSettings')).managerNames).toEqual({ u1: 'Ana' });
    // u1 by account id: saves settings and edits the managers list itself.
    expect(await edit(as(), { staleDays: 7, managers: ['u2'] })).toEqual({ ok: true });
    expect([(await saved()).staleDays, (await saved()).managers]).toEqual([7, ['u2']]);
    // u1 by group only.
    expect((await call('boot', {}, as(['leads']))).role).toBe('admin');
    expect(await edit(as(['leads']), { managerGroups: [] })).toEqual({ ok: true });
    // No longer a manager, not a Jira admin: refused, and nothing changes.
    expect((await call('saveSettings', { settings: { ...(await saved()), staleDays: 1, managers: ['u1'] } }, as(['leads']))).code).toBe('forbidden');
    expect((await call('getSettings', {}, as(['editors']))).error).toMatch(/app managers/);
    expect([(await saved()).staleDays, (await saved()).managers, (await saved()).managerGroups]).toEqual([7, ['u2'], []]);
    expect((await call('getSettings', {}, as([], true))).settings).toBeTruthy();
  });

  it('previews, creates, imports again and records the history', async () => {
    const { call, as, store } = await setup({ groups: ['editors'] });
    const p = await call('previewImport', { csv: CSV1, system: 'Alpha' });
    expect(p.systems).toMatchObject([{ name: 'Alpha', id: null, rev: 0, servers: 2, changeCount: 5 }]);
    expect((await call('importReport', { csv: CSV1, system: 'Alpha', base: { Alpha: 0 } })).error).toMatch(/not in the inventory/);
    expect(await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: { Alpha: 0 }, file: 'a.csv' })).toMatchObject({ systems: [{ id: 'alpha' }], servers: 2, changes: 5 });

    const boot = await call('boot');
    expect(boot.systems[0]).toMatchObject({ id: 'alpha', name: 'Alpha', products: { 'Component A': ['4.2.0', '4.3.0'], 'Component B': ['3.8', '3.8'] } });

    const CSV2 = 'Server,Product,Version\nSRV-1,Component A,4.3.0\n';
    const p2 = await call('previewImport', { csv: CSV2, system: 'alpha' });
    expect(p2.systems[0]).toMatchObject({ name: 'Alpha', id: 'alpha', rev: 1 });
    expect((await call('importReport', { csv: CSV2, system: 'Alpha', base: { Alpha: 0 } })).code).toBe('stale');
    await call('importReport', { csv: CSV2, system: 'Alpha', base: { Alpha: 1 } });
    const sys = await call('system', { id: 'alpha' });
    expect(sys.system.servers.map(s => s.name)).toEqual(['SRV-1']);
    expect(sys.log[0].changes).toEqual([
      { kind: 'version-changed', server: 'SRV-1', product: 'Component A', from: '4.2.0', to: '4.3.0' },
      { kind: 'server-removed', server: 'SRV-2' }
    ]);
    expect(sys.log[0].byName).toBe('Ana');
    expect((await store.get('imports')).map(i => i.ok)).toEqual([true, false, true, false]);
  });

  it('edits attributes and archives, and serves the ticket panel', async () => {
    const { call } = await setup({ groups: ['editors'] });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    expect((await call('saveAttributes', { id: 'alpha', customer: 'ACME', environment: 'production', notes: '' })).ok).toBe(true);
    expect((await call('saveAttributes', { id: 'alpha', environment: 'moon' })).error).toMatch(/environment/);
    await call('archive', { id: 'alpha', archived: true });
    expect((await call('boot')).systems[0]).toMatchObject({ customer: 'ACME', environment: 'production', archived: true });
    const panel = await call('issue');
    expect(panel.state).toBe('ok');
    expect(panel.systems[0].entry.id).toBe('alpha');
  });

  it('web trigger: refuses without the token, imports with it, refuses unknown systems', async () => {
    const { call, service, as } = await setup({ groups: ['editors'] });
    expect((await service.webImport({ token: 'x', system: 'Alpha', csv: CSV1 })).status).toBe(401);
    const { token } = await call('newToken', {}, as([], true));
    expect(token).toMatch(/^[\w-]{43}$/);
    expect((await service.webImport({ token: token + 'x', system: 'Alpha', csv: CSV1 })).status).toBe(401);
    expect(await service.webImport({ token, system: 'Alpha', csv: CSV1 })).toMatchObject({ status: 400, body: { ok: false, error: expect.stringMatching(/Not in the inventory: Alpha/) } });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    expect(await service.webImport({ token, system: 'Alpha', csv: 'Server,Product,Version\nSRV-1,Component A,5.0\n' })).toEqual({ status: 200, body: { ok: true, system: 'Alpha', servers: 1, changes: 2 } });
    // Regenerating invalidates the old token.
    await call('newToken', {}, as([], true));
    expect((await service.webImport({ token, system: 'Alpha', csv: CSV1 })).status).toBe(401);
  });

  it('takes release lists by web trigger and upload, and marks systems behind them', async () => {
    const { call, service, as, store } = await setup({ groups: ['editors'] });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    const old = new Date(Date.now() - 100 * 86400000).toISOString();
    expect((await service.webReleases({ token: 'x', csv: '' })).status).toBe(401);
    const { token } = await call('newToken', {}, as([], true));
    expect(await service.webReleases({ token, csv: 'Product,Version,Released\nComponent A,4.2.1,' + old + '\nComponent A,4.3.0,' + old + '\n' })).toMatchObject({ status: 200, body: { ok: true, products: ['Component A'], versions: 2 } });
    expect((await service.webReleases({ token, csv: 'nonsense' })).status).toBe(400);
    expect((await call('boot')).behind).toEqual({ 'Component A': { '4.2.0': { mark: 'warn', level: 'sp', version: '4.2.1', days: 100 } } });
    expect((await call('system', { id: 'alpha' })).behind['Component A']).toEqual({ '4.2.0': expect.objectContaining({ version: '4.2.1' }) });
    expect((await call('issue')).behind['Component A']['4.2.0'].mark).toBe('warn');
    // Upload is admin-only, replaces only the products it names, and both show in recent imports.
    expect((await call('importReleases', { csv: 'Product,Version,Released\nComponent B,3.9,' + old + '\n' })).code).toBe('forbidden');
    await call('importReleases', { csv: 'Product,Version,Released\nComponent B,3.9,' + old + '\n', file: 'r.csv' }, as([], true));
    expect(Object.keys((await store.get('releases')).products)).toEqual(['Component A', 'Component B']);
    expect((await call('getSettings', {}, as([], true))).releases.products['Component B']).toEqual({ count: 1, newest: { version: '3.9', at: old } });
    expect((await store.get('imports')).slice(0, 3).map(i => [i.systems[0], i.ok])).toEqual([['Release list', true], ['Release list', false], ['Release list', true]]);
  });

  it('keeps the history of a system that is often sent without changes small', async () => {
    const { call, service, as, store } = await setup({ groups: ['editors'] });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    const { token } = await call('newToken', {}, as([], true));
    for (let i = 0; i < 250; i++) expect((await service.webImport({ token, system: 'Alpha', csv: CSV1 })).status).toBe(200);
    const log = await store.get('log:alpha');
    expect(log).toHaveLength(200);
    expect(log[0].changes).toEqual([]);
  });

  it('lets only one of two saves of the same system at the same moment win', async () => {
    const { call } = await setup({ groups: ['editors'] });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    const both = await Promise.all(['ACME', 'Initech'].map(customer => call('saveAttributes', { id: 'alpha', customer, environment: 'test', notes: '' })));
    expect(both.map(r => r.code ?? 'ok').sort()).toEqual(['ok', 'stale']);
    const winner = both[0].ok ? 'ACME' : 'Initech';
    expect((await call('boot')).systems[0].customer).toBe(winner);
  });

  it('still lists systems from the list key of older versions', async () => {
    const { call, store } = await setup();
    await store.set('systems', { rev: 3, systems: { old: { id: 'old', name: 'Old', products: {}, servers: 1 } } });
    expect((await call('boot')).systems.map(s => s.name)).toEqual(['Old']);
  });

  const BYSYS = { ...LONG, name: 'By system', columns: { ...LONG.columns, system: 'System' } };
  const report = names => 'System,Server,Product,Version\n' + names.map(n => n + ',S1,Component B,1\n').join('');
  const importAll = (call, names) => call('importReport', { csv: report(names), profile: 'By system', create: names, base: {} });
  const withProfile = async store => store.set('settings', { ...(await store.get('settings')), profiles: [LONG, BYSYS] });

  it('keeps the imports list in one storage key, newest first', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    await withProfile(store);
    await store.set('imports', Array.from({ length: 200 }, (_, i) => ({ at: 'old' + i, systems: [], ok: false, error: 'x'.repeat(2000) })));
    const names = Array.from({ length: 12 }, (_, i) => 'Sys' + i);
    expect((await importAll(call, names)).servers).toBe(12);
    const list = await store.get('imports');
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(230 * 1024);
    expect(list[0].systems).toEqual([...names.slice(0, 10), '+2 more']);
    expect(list.at(-1).at).toMatch(/^old/);
  });

  it('keeps older imports when one refused import names a huge header', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    await store.set('imports', Array.from({ length: 50 }, (_, i) => ({ at: 'old' + i, systems: [], ok: true, result: '' })));
    const huge = { csv: Array.from({ length: 30000 }, (_, i) => 'Column' + i).join(',') + '\n', system: 'Alpha', create: ['Alpha'], base: {} }; // about 330 KB
    expect((await call('importReport', huge)).error).toMatch(/Headers found: Column0, .*Column19, …\.$/);
    expect(await store.get('imports')).toHaveLength(51);
    // An entry too large for the key (stored by an older version) is skipped, not counted against the older ones.
    await store.set('imports', [{ at: 'huge', systems: [], ok: false, error: 'x'.repeat(300 * 1024) }, ...(await store.get('imports'))]);
    await call('importReport', huge);
    expect((await store.get('imports')).map(i => i.at)).not.toContain('huge');
    expect(await store.get('imports')).toHaveLength(52);
  });

  it('records the systems that saved when another one fails', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    await withProfile(store);
    const claim = store.claim;
    store.claim = async k => !k.startsWith('system-rev:bravo') && claim(k);
    expect((await importAll(call, ['Alpha', 'Bravo'])).code).toBe('stale');
    expect(await store.get('system:alpha')).toMatchObject({ rev: 1 });
    expect(await store.get('system:bravo')).toBeUndefined();
    expect((await store.get('imports')).map(i => [i.ok, i.systems])).toEqual([[false, []], [true, ['Alpha']]]);
  });

  it('gives a second new system with the same slug its own id', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    await withProfile(store);
    expect((await importAll(call, ['Alpha Prod', 'Alpha-Prod'])).systems.map(s => s.id)).toEqual(['alpha-prod', 'alpha-prod-2']);
  });

  it('caps a log entry at 1,000 changes and refuses a system too large for one key', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    const servers = n => 'Server,Product,Version\n' + Array.from({ length: n }, (_, i) => 'S'.repeat(90) + i + ',Component B,1\n').join('');
    await call('importReport', { csv: servers(501), system: 'Alpha', create: ['Alpha'], base: {} });
    const [entry] = await store.get('log:alpha');
    expect([entry.changes.length, entry.more]).toEqual([1000, 2]);
    expect((await call('importReport', { csv: servers(2000), system: 'Bravo', create: ['Bravo'], base: {} })).error).toMatch(/Bravo is too large to store \(2000 servers\)/);
  });

  it('caps the preview at 30 changes per system and keeps the full count', async () => {
    const { call } = await setup({ groups: ['editors'] });
    const csv = 'Server,Product,Version\n' + Array.from({ length: 40 }, (_, i) => 'SRV-' + i + ',Component B,1\n').join('');
    const [s] = (await call('previewImport', { csv, system: 'Alpha' })).systems;
    expect([s.changes.length, s.changeCount]).toEqual([30, 80]);
  });

  it('refuses a report with no servers instead of wiping the system', async () => {
    const { call } = await setup({ groups: ['editors'] });
    expect((await call('previewImport', { csv: 'Server,Product,Version\n', system: 'Alpha' })).error).toMatch(/no servers/);
    expect((await call('previewImport', { csv: 'Server,Product,Version\nSRV-1,Component A renamed,4.2\n', system: 'Alpha' })).error).toMatch(/No tracked software with a version/);
  });

  it('refuses a report whose Version cells are blank instead of clearing every version', async () => {
    const { call, store } = await setup({ groups: ['editors'] });
    await call('importReport', { csv: CSV1, system: 'Alpha', create: ['Alpha'], base: {} });
    const before = await store.get('system:alpha');
    expect((await call('importReport', { csv: 'Server,Product,Version\nSRV-1,Component A,\nSRV-2,Component B,\n', system: 'Alpha', base: { Alpha: 1 } })).error).toMatch(/No tracked software with a version/);
    expect(await store.get('system:alpha')).toEqual(before);
  });
});

describe('request templates', () => {
  it('give bodies the profile and the release reader accept', () => {
    const wide = { ...demo.PROFILES[1], columns: { ...demo.PROFILES[1].columns, system: 'System' } };
    const t = requestTemplates([LONG, ...demo.PROFILES, wide], demo.PRODUCTS, 'https://x/hook');
    expect(t.map(x => x.key)).toEqual(['report-0', 'report-1', 'report-2', 'report-3', 'releases']);
    expect(t[0].curl).toContain('"https://x/hook?system=Alpha&profile=Tool"');
    expect(t[4].powershell).toBe("Invoke-RestMethod -Method Post -Uri 'https://x/hook?releases=1' `\n  -Headers @{ Authorization = 'Bearer <token>' } `\n  -InFile 'releases.csv'");
    expect(requestTemplates([{ ...LONG, name: "Bob's tool" }], [], "https://x/h")[0].powershell).toContain("-Uri 'https://x/h?system=Alpha&profile=Bob''s%20tool'");
    expect(t[1].curl).toContain('?profile=Inventory%20tool"');
    for (const [i, p] of [LONG, ...demo.PROFILES, wide].entries()) {
      const r = readReport(t[i].body, p, demo.PRODUCTS, 'Alpha');
      expect([r.warnings, r.droppedCount, r.systems.map(s => s.name)], p.name).toEqual([[], 0, ['Alpha']]);
      expect(r.systems[0].servers[0].products).toEqual({ 'Core Server': '3.8.3.567 CU8', Gateway: '3.8.3', Database: '2.9.0.12' });
    }
    expect(readReleases(t[4].body, demo.PRODUCTS).products['Core Server'].map(v => v.version)).toEqual(['3.8.3.567 CU9', '3.8.3.567 CU8']);
  });
});

describe('local preview', () => {
  it('seeds the demo through the real import path', async () => {
    const mem = new Map();
    globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k), key: i => [...mem.keys()][i] ?? null, get length() { return mem.size; } };
    const { localCall } = await import('../static/common/local.js');
    const boot = await localCall('boot', {});
    expect(boot.systems.map(s => s.name).sort()).toEqual(['Alpha', 'Alpha Test', 'Bravo', 'Charlie']);
    expect(boot.systems.find(s => s.id === 'bravo').products['Core Server']).toEqual(['5.1.3', '5.2.0']);
    expect((await localCall('system', { id: 'alpha' })).log).toHaveLength(2);
    expect((await localCall('issue', {})).systems.map(s => !!s.entry)).toEqual([true, false]);
    expect(await localCall('fieldCheck', {})).toEqual({ optionsWithoutSystem: ['Delta'], systemsWithoutOption: ['Charlie'] });
    const age = s => (Date.now() - Date.parse(boot.systems.find(x => x.id === s).lastImport.at)) / 86400000;
    expect([age('charlie') > 30, age('alpha-test') < 30]).toEqual([true, true]);
    expect(Object.fromEntries(Object.entries(boot.behind['Core Server']).map(([v, m]) => [v, m.mark]))).toEqual({ '4.9.7': 'notice', '5.1.3': 'warn', '5.2.0': 'alert' });
    expect(boot.behind['Gateway']['2.9.0']).toMatchObject({ mark: 'warn', level: 'hotfix' });
    expect((await localCall('loadDemo', {})).error).toMatch(/empty inventory/);
  });
});

describe('file upload', () => {
  it('reads UTF-8, and falls back to Windows-1252 for Excel\'s plain CSV', async () => {
    const { decodeText } = await import('../static/common/ui.js');
    expect(decodeText(new TextEncoder().encode('\uFEFFMüller AG'))).toBe('Müller AG');
    expect(decodeText(Uint8Array.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x20, 0x80]))).toBe('Müller €');
  });
});

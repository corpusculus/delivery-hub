import { describe, it, expect } from 'vitest';
import { parseCsv, sniffDelimiter, csvLine } from '../src/shared/csv.js';
import { compareVersions, versionRange } from '../src/shared/version.js';
import { readReport, diffServers, productMatcher } from '../src/shared/import.js';
import { validateSettings, defaultSettings, slug } from '../src/shared/validate.js';
import { createService, fieldValues } from '../src/service.js';

const memoryStore = () => {
  const m = new Map();
  return { m, get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), claim: async k => (m.has(k) ? false : (m.set(k, 1), true)) };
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
  });
  it('takes the range across servers and doubled cells', () => {
    expect(versionRange(['4.3.0', '4.2.1 / 4.10', '4.2.1'])).toEqual(['4.2.1', '4.10']);
    expect(versionRange([])).toBeNull();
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
});

describe('validation', () => {
  it('rebuilds settings and keeps the stored token hash', () => {
    const s = validateSettings({ ...defaultSettings(), products: PRODUCTS, tokenHash: 'evil', viewerGroups: [' ops ', 'ops'], staleDays: 30 }, { tokenHash: 'abc' });
    expect(s.tokenHash).toBe('abc');
    expect(s.viewerGroups).toEqual(['ops']);
    expect(() => validateSettings({ ...defaultSettings(), products: [PRODUCTS[0], { name: 'component a' }] })).toThrow(/Two products/);
    expect(() => validateSettings({ ...defaultSettings(), systemField: 'summary' })).toThrow(/custom field/);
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

  it('refuses a report with no servers instead of wiping the system', async () => {
    const { call } = await setup({ groups: ['editors'] });
    expect((await call('previewImport', { csv: 'Server,Product,Version\n', system: 'Alpha' })).error).toMatch(/no servers/);
  });
});

describe('local preview', () => {
  it('seeds the demo through the real import path', async () => {
    const mem = new Map();
    globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
    const { localCall } = await import('../static/common/local.js');
    const boot = await localCall('boot', {});
    expect(boot.systems.map(s => s.name).sort()).toEqual(['Alpha', 'Alpha Test', 'Bravo', 'Charlie']);
    expect(boot.systems.find(s => s.id === 'bravo').products['Core Server']).toEqual(['5.1.3', '5.2.0']);
    expect((await localCall('system', { id: 'alpha' })).log).toHaveLength(2);
    expect((await localCall('issue', {})).systems.map(s => !!s.entry)).toEqual([true, false]);
    expect(await localCall('fieldCheck', {})).toEqual({ optionsWithoutSystem: ['Delta'], systemsWithoutOption: ['Charlie'] });
    const age = s => (Date.now() - Date.parse(boot.systems.find(x => x.id === s).lastImport.at)) / 86400000;
    expect([age('charlie') > 30, age('alpha-test') < 30]).toEqual([true, true]);
    expect((await localCall('loadDemo', {})).error).toMatch(/empty inventory/);
  });
});

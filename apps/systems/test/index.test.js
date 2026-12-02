// The web trigger as Forge calls it: headers, method and reply keys, over a stand-in for Forge storage.
import { describe, it, expect, vi } from 'vitest';
import { createService } from '../src/service.js';
import { defaultSettings } from '../src/shared/validate.js';

const m = vi.hoisted(() => new Map());
vi.mock('@forge/kvs', () => ({
  WhereConditions: { beginsWith: prefix => prefix },
  kvs: {
    get: async k => structuredClone(m.get(k)),
    set: async (k, v, opts) => { if (opts?.keyPolicy === 'FAIL_IF_EXISTS' && m.has(k)) throw new Error('key exists'); m.set(k, structuredClone(v)); },
    query: () => { let prefix = ''; const q = { where: (_, p) => ((prefix = p), q), limit: () => q, cursor: () => q, getMany: async () => ({ results: [...m].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })) }) }; return q; }
  }
}));
vi.mock('@forge/api', () => ({ default: {}, route: String.raw, assumeTrustedRoute: p => p, webTrigger: { getUrl: async () => 'https://x' } }));
vi.mock('@forge/resolver', () => ({ default: class { define() {} getDefinitions() { return {}; } } }));
const { importHook } = await import('../src/index.js');

const CSV = 'Server,Product,Version\nSRV-1,Component A,4.2.0\n';
const post = (auth, csv = CSV) => importHook({ method: 'POST', headers: auth ? { authorization: [auth] } : {}, queryParameters: { system: ['Alpha'] }, body: csv });

describe('web trigger', () => {
  it('reads the token from the header and answers with the reply keys in manifest.yml', async () => {
    const mem = { get: async k => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), claim: async k => (m.has(k) ? false : (m.set(k, 1), true)), list: async p => [...m].filter(([k]) => k.startsWith(p)).map(([, v]) => structuredClone(v)) };
    await mem.set('settings', { ...defaultSettings(), products: [{ name: 'Component A', match: '' }], profiles: [{ name: 'Tool', shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: '', server: 'Server', product: 'Product', version: 'Version', site: '', os: '' } }] });
    expect(await post('Bearer anything')).toEqual({ outputKey: 'unauthorized' }); // no token made yet
    const service = createService({ store: mem, jira: null }), admin = { accountId: 'u1', isAdmin: async () => true, groups: async () => [] };
    await service.handle('importReport', admin, { csv: CSV, system: 'Alpha', create: ['Alpha'], base: {} });
    const { token } = await service.handle('newToken', admin, {});

    expect(await importHook({ method: 'GET', headers: { authorization: ['Bearer ' + token] } })).toEqual({ outputKey: 'method' });
    expect(await post()).toEqual({ outputKey: 'unauthorized' });
    expect(await post('Bearer ' + token + 'x')).toEqual({ outputKey: 'unauthorized' });
    expect(await post('bearer ' + token, 'Server,Product,Version\nSRV-1,Component A,4.3.0\n')).toEqual({ outputKey: 'ok' });
    expect(m.get('system:alpha').servers[0].products).toEqual({ 'Component A': '4.3.0' });
    expect(await post('Bearer ' + token, 'Server,Product,Version\n')).toEqual({ outputKey: 'refused' });
    // Another save already took the next revision: claim answers false, the import is busy.
    m.set('system-rev:alpha:3', 1);
    expect(await post('Bearer ' + token, 'Server,Product,Version\nSRV-1,Component A,4.4.0\n')).toEqual({ outputKey: 'busy' });
    expect(m.get('system:alpha').servers[0].products).toEqual({ 'Component A': '4.3.0' });
  });
});

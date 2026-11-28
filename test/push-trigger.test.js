// The push web trigger in src/index.js, with Forge's modules replaced by in-memory stand-ins.
import { it, expect, vi } from 'vitest';
vi.mock('@forge/resolver', () => ({ default: class { define() {} getDefinitions() { return {}; } } }));
vi.mock('@forge/api', () => ({ default: { asUser: () => ({}), asApp: () => ({}) }, route: () => '' }));
vi.mock('@forge/kvs', () => { const m = new Map(); return { kvs: { get: async k => m.get(k), set: async (k, v) => void m.set(k, v) } }; });

it('push web trigger: off without a token, checks the Bearer token, refuses bad bodies', async () => {
  const { push } = await import('../src/index.js');
  const req = (auth, body = '{"tasks":[{"id":"x","remove":true}]}') => ({ headers: auth ? { Authorization: [auth] } : {}, body });
  expect(await push(req('Bearer abc'))).toEqual({ outputKey: 'unauthorized' }); // RELAY_PUSH_TOKEN not set
  process.env.RELAY_PUSH_TOKEN = 'abc';
  expect(await push(req('Bearer abd'))).toEqual({ outputKey: 'unauthorized' });
  expect(await push(req(null))).toEqual({ outputKey: 'unauthorized' });
  expect(await push(req('Bearer abc', 'nope'))).toEqual({ outputKey: 'refused' });
  expect(await push(req('Bearer abc', '{"tasks":[]}'))).toEqual({ outputKey: 'refused' });
  expect(await push(req('Bearer abc'))).toEqual({ outputKey: 'accepted' });
});

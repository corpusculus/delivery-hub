// Local preview backend: the real service with browser storage, a stand-in for Jira, and demo systems.
import { createService } from '../../src/service.js';
import { defaultSettings } from '../../src/shared/validate.js';

const P = 'census.local.';
const store = {
  get: async key => JSON.parse(localStorage.getItem(P + key) ?? 'null') ?? undefined,
  set: async (key, value) => localStorage.setItem(P + key, JSON.stringify(value)),
  list: async prefix => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k.startsWith(P + prefix)).map(k => JSON.parse(localStorage.getItem(k))),
  claim: async key => (localStorage.getItem(P + key) ? false : (localStorage.setItem(P + key, '1'), true))
};
const jira = {
  names: async () => ({ 'local-preview': 'You (preview)' }),
  issueField: async () => [{ value: 'Alpha' }, { value: 'Delta' }],
  fields: async () => [{ id: 'customfield_10050', name: 'System', custom: true }, { id: 'customfield_10051', name: 'Customer', custom: true }],
  fieldOptions: async () => ['Alpha', 'Alpha Test', 'Bravo', 'Delta'],
  triggerUrl: async () => 'https://example.invalid/x1/census-demo'
};
const service = createService({ store, jira });

export const localRole = () => localStorage.getItem(P + 'role') ?? 'admin';
export const setLocalRole = role => localStorage.setItem(P + 'role', role);
const ctx = () => ({ accountId: 'local-preview', isAdmin: async () => localRole() === 'admin', groups: async () => (localRole() === 'editor' ? ['inventory-editors'] : []), issueKey: 'OPS-42' });

async function seed() {
  if (await store.get('settings')) return;
  await store.set('settings', { ...defaultSettings(), editorGroups: ['inventory-editors'], systemField: 'customfield_10050' });
  await service.handle('loadDemo', { ...ctx(), isAdmin: async () => true }, {});
}
const ready = seed();

export async function localCall(name, payload) {
  await ready;
  return service.handle(name, ctx(), structuredClone(payload));
}
export function resetDemo() {
  Object.keys(localStorage).filter(k => k.startsWith(P)).forEach(k => localStorage.removeItem(k));
  location.reload();
}

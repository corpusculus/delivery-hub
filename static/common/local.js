// Local preview backend: the real service with browser storage, a stand-in for Jira, and demo systems.
import { createService } from '../../src/service.js';
import { defaultSettings } from '../../src/shared/validate.js';

const P = 'census.local.';
const store = {
  get: async key => JSON.parse(localStorage.getItem(P + key) ?? 'null') ?? undefined,
  set: async (key, value) => localStorage.setItem(P + key, JSON.stringify(value)),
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

const FIRST = `System,Server,Site,OS,Software,Version
Alpha,ALP-APP-01,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-01,Primary,Windows Server 2022,Notepad++,8.6
Alpha,ALP-APP-02,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-GW-01,Primary,Ubuntu 22.04,Gateway Service,2.8.0
Alpha,ALP-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4335
Alpha,ALP-DB-01,Primary,Windows Server 2019,Reporting,3.4
Alpha,ALP-APP-11,Backup,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-11,Backup,Windows Server 2022,7-Zip,23.01
Alpha Test,ALT-ALL-01,,Windows Server 2022,Core Server x64,5.2.0-rc2
Alpha Test,ALT-ALL-01,,Windows Server 2022,Gateway Service,2.9.0
Alpha Test,ALT-ALL-01,,Windows Server 2022,SQL Engine,16.0.1000
Bravo,BRV-APP-01,Primary,Windows Server 2019,Core Server x64,5.1.3
Bravo,BRV-APP-02,Primary,Windows Server 2019,Core Server x64,5.1.3
Bravo,BRV-APP-01,Primary,Windows Server 2019,Field Agent,1.12
Bravo,BRV-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4335
Charlie,CHA-APP-01,,Windows Server 2016,Core Server x64,4.9.7
Charlie,CHA-APP-01,,Windows Server 2016,Reporting,3.1
Charlie,CHA-DB-01,,Windows Server 2016,SQL Engine,13.0.6300
`;
const SECOND = `System,Server,Site,OS,Software,Version
Alpha,ALP-APP-01,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-02,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-GW-01,Primary,Ubuntu 22.04,Gateway Service,2.9.0
Alpha,ALP-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4345
Alpha,ALP-DB-01,Primary,Windows Server 2019,Reporting,3.5
Alpha,ALP-APP-11,Backup,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-12,Backup,Windows Server 2022,Core Server x64,5.1.3
Bravo,BRV-APP-01,Primary,Windows Server 2019,Core Server x64,5.2.0
Bravo,BRV-APP-02,Primary,Windows Server 2019,Core Server x64,5.1.3
Bravo,BRV-APP-01,Primary,Windows Server 2019,Field Agent,1.14
Bravo,BRV-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4345
`;
const ATTRIBUTES = {
  alpha: { customer: 'Customer A', environment: 'production', notes: 'Primary site and a backup site.' },
  'alpha-test': { customer: 'Customer A', environment: 'test', notes: '' },
  bravo: { customer: 'Customer B', environment: 'production', notes: 'Upgrade to 5.2 in progress.' },
  charlie: { customer: 'Customer C', environment: 'production', notes: '' }
};

async function seed() {
  if (await store.get('settings')) return;
  await store.set('settings', {
    ...defaultSettings(),
    products: [
      { name: 'Core Server', match: 'Core Server*' }, { name: 'Gateway', match: 'Gateway Service, GW-Svc*' }, { name: 'Database', match: 'SQL Engine*' },
      { name: 'Reporting', match: 'Reporting*' }, { name: 'Field Agent', match: 'Field Agent*' }
    ],
    profiles: [
      { name: 'Inventory tool', shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: 'System', server: 'Server', product: 'Software', version: 'Version', site: 'Site', os: 'OS' } },
      { name: 'Old Excel', shape: 'wide', delimiter: 'auto', headerRow: 2, columns: { system: '', server: 'Server', product: '', version: '', site: 'Site', os: 'OS' } }
    ],
    editorGroups: ['inventory-editors'], systemField: 'customfield_10050'
  });
  const admin = { ...ctx(), isAdmin: async () => true };
  for (const csv of [FIRST, SECOND]) {
    const p = await service.handle('previewImport', admin, { csv, profile: 'Inventory tool' });
    await service.handle('importReport', admin, { csv, profile: 'Inventory tool', file: 'inventory-report.csv', create: p.systems.map(s => s.name), base: Object.fromEntries(p.systems.map(s => [s.name, s.rev])) });
  }
  for (const [id, a] of Object.entries(ATTRIBUTES)) await service.handle('saveAttributes', admin, { id, ...a });
  // Charlie's report stopped arriving: date its import back so the list shows it as stale.
  const old = new Date(Date.now() - 47 * 86400000).toISOString(), charlie = await store.get('system:charlie'), summary = await store.get('systems');
  charlie.lastImport.at = summary.systems.charlie.lastImport.at = old;
  await store.set('system:charlie', charlie);
  await store.set('systems', summary);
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

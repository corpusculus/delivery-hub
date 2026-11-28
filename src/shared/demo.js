// Demo inventory: two reports from a made-up reporting tool, loaded through the real import path.
// The first is dated weeks back so Charlie, missing from the second, shows as stale.
export const PRODUCTS = [
  { name: 'Core Server', match: 'Core Server*' }, { name: 'Gateway', match: 'Gateway Service, GW-Svc*' }, { name: 'Database', match: 'SQL Engine*' },
  { name: 'Reporting', match: 'Reporting*' }, { name: 'Field Agent', match: 'Field Agent*' }
];
export const PROFILES = [
  { name: 'Inventory tool', shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: 'System', server: 'Server', product: 'Software', version: 'Version', site: 'Site', os: 'OS' } },
  { name: 'Old Excel', shape: 'wide', delimiter: 'auto', headerRow: 2, columns: { system: '', server: 'Server', product: '', version: '', site: 'Site', os: 'OS' } }
];
export const FIRST = `System,Server,Site,OS,Software,Version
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
export const SECOND = `System,Server,Site,OS,Software,Version
Alpha,ALP-APP-01,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-02,Primary,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-GW-01,Primary,Ubuntu 22.04,Gateway Service,2.9.0
Alpha,ALP-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4345
Alpha,ALP-DB-01,Primary,Windows Server 2019,Reporting,3.5
Alpha,ALP-APP-11,Backup,Windows Server 2022,Core Server x64,5.1.3
Alpha,ALP-APP-12,Backup,Windows Server 2022,Core Server x64,5.1.3
Alpha Test,ALT-ALL-01,,Windows Server 2022,Core Server x64,5.2.0
Alpha Test,ALT-ALL-01,,Windows Server 2022,Gateway Service,2.9.0
Alpha Test,ALT-ALL-01,,Windows Server 2022,SQL Engine,16.0.1000
Bravo,BRV-APP-01,Primary,Windows Server 2019,Core Server x64,5.2.0
Bravo,BRV-APP-02,Primary,Windows Server 2019,Core Server x64,5.1.3
Bravo,BRV-APP-01,Primary,Windows Server 2019,Field Agent,1.14
Bravo,BRV-DB-01,Primary,Windows Server 2019,SQL Engine,15.0.4345
`;
export const ATTRIBUTES = {
  alpha: { customer: 'Customer A', environment: 'production', notes: 'Primary site and a backup site.' },
  'alpha-test': { customer: 'Customer A', environment: 'test', notes: '' },
  bravo: { customer: 'Customer B', environment: 'production', notes: 'Upgrade to 5.2 in progress.' },
  charlie: { customer: 'Customer C', environment: 'production', notes: '' }
};

// Released versions, days ago: Charlie is a release behind, Alpha and Bravo a service pack, Alpha Test a critical update,
// Alpha's gateway a hotfix.
const RELEASED = [['Core Server', '4.9.7', 420], ['Core Server', '5.1.3', 300], ['Core Server', '5.1.4', 95], ['Core Server', '5.2.0', 60], ['Core Server', '5.2.0 CU1', 9],
  ['Gateway Service', '2.9.0', 50], ['Gateway Service', '2.9.0.12', 35]];
export const releases = (now = Date.now()) => 'Product,Version,Released\n' + RELEASED.map(([p, v, d]) => p + ',' + v + ',' + new Date(now - d * 86400000).toISOString()).join('\n');

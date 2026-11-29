// Starting points for a new sender: the web trigger request and a sample CSV body, per import profile and for release lists.
import { csvLine } from '../../src/shared/csv.js';

const EXAMPLE = { system: 'Alpha', server: 'ALP-APP-01', site: 'Primary', os: 'Windows Server 2022' };
const VERSIONS = ['3.8.3.567 CU8', '3.8.3', '2.9.0.12'];

const curl = (url, file) => 'curl -X POST "' + url + '" \\\n  -H "Authorization: Bearer <token>" \\\n  --data-binary @' + file;
// Single quotes: PowerShell expands nothing inside them; a quote is doubled.
const ps = s => "'" + s.replace(/'/g, "''") + "'";
const powershell = (url, file) => 'Invoke-RestMethod -Method Post -Uri ' + ps(url) + ' `\n  -Headers @{ Authorization = \'Bearer <token>\' } `\n  -InFile ' + ps(file);
const requests = (url, file) => ({ file, curl: curl(url, file), powershell: powershell(url, file) });

/** A report a profile reads: its columns in its header row, a title above it when the header row is lower, two servers. */
function sampleReport(p, products) {
  const names = (products.length ? products.map(x => x.name) : ['Core Server']).slice(0, 3);
  const fixed = ['system', 'server', 'site', 'os'].filter(c => p.columns[c]);
  const servers = [EXAMPLE, { ...EXAMPLE, server: 'ALP-APP-02' }];
  const rows = p.shape === 'long'
    ? [[...fixed, 'product', 'version'].map(c => p.columns[c]), ...servers.flatMap(sv => names.map((n, i) => [...fixed.map(c => sv[c]), n, VERSIONS[i]]))]
    : [[...fixed.map(c => p.columns[c]), ...names], ...servers.map(sv => [...fixed.map(c => sv[c]), ...names.map((n, i) => VERSIONS[i])])];
  return [...Array.from({ length: p.headerRow - 1 }, (_, i) => [i ? '' : 'Inventory report']), ...rows].map(csvLine).join('\n') + '\n';
}

/** [{ key, label, curl, powershell, file, body }]: one per import profile, then the release list. */
export function requestTemplates(profiles, products, url = '<web trigger URL>', now = Date.now()) {
  const names = (products.length ? products.map(x => x.name) : ['Core Server']).slice(0, 3);
  const day = d => new Date(now - d * 86400000).toISOString().slice(0, 19) + 'Z';
  return [
    ...profiles.map((p, i) => ({
      key: 'report-' + i, label: 'Report: ' + p.name, body: sampleReport(p, products),
      ...requests(url + (p.columns.system ? '?' : '?system=' + EXAMPLE.system + '&') + 'profile=' + encodeURIComponent(p.name), 'report.csv')
    })),
    {
      key: 'releases', label: 'Release list (from JFrog)', ...requests(url + '?releases=1', 'releases.csv'),
      body: [['Product', 'Version', 'Released'], ...names.flatMap((n, i) => [[n, VERSIONS[i], day(40)], [n, VERSIONS[i].replace(/\d+$/, d => +d + 1), day(5)]])].map(csvLine).join('\n') + '\n'
    }
  ];
}

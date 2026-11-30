// Reading a report: profile column mapping (long and wide), the snapshot per system, and the diff against the last one.
import { parseCsv, sniffDelimiter } from './csv.js';
import { fail, clip } from './validate.js';

export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 50000;
const glob = s => new RegExp('^' + s.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
/** The first header cells, for messages: a file with thousands of columns must not make an error that big. */
export const headerList = header => { const h = header.filter(Boolean); return (h.slice(0, 20).map(c => clip(c, 60)).join(', ') || 'none') + (h.length > 20 ? ', …' : ''); };

/** The header cells and the non-empty rows below them, within the size limits. Delimiter 'auto' reads it off the header row. */
export function readTable(text, delimiter, headerRow = 1) {
  text = String(text ?? '');
  if (new TextEncoder().encode(text).length > MAX_BYTES) fail('The file is larger than 5 MB.');
  const all = parseCsv(text, delimiter === 'auto' ? sniffDelimiter(text, headerRow) : delimiter === 'tab' ? '\t' : delimiter);
  const rows = all.slice(headerRow).filter(r => r.some(c => c.trim()));
  if (rows.length > MAX_ROWS) fail('The file has ' + rows.length + ' rows; at most ' + MAX_ROWS + ' are read.');
  return { header: (all[headerRow - 1] ?? []).map(h => h.trim()), rows };
}

/** Report software name → tracked product name, or null. A product matches its own name and its match names (* = anything). */
export function productMatcher(products) {
  const rules = products.map(p => ({ name: p.name, res: [p.name, ...String(p.match ?? '').split(',')].map(s => s.trim()).filter(Boolean).map(glob) }));
  return raw => rules.find(r => r.res.some(re => re.test(raw)))?.name ?? null;
}

/**
 * The servers per system in a report. `fallbackSystem` names the system when the profile has no system column.
 * Software that matches no tracked product is dropped and listed, so a missing match is noticed.
 */
export function readReport(text, profile, products, fallbackSystem = '') {
  const { header, rows } = readTable(text, profile.delimiter, profile.headerRow);

  const long = profile.shape === 'long', cols = {}, warnings = [];
  const required = long ? ['system', 'server', 'product', 'version'] : ['system', 'server'];
  for (const key of ['system', 'server', 'product', 'version', 'site', 'os']) {
    if (!long && (key === 'product' || key === 'version')) continue;
    const name = profile.columns[key] ?? '';
    cols[key] = name ? header.findIndex(h => h.toLowerCase() === name.toLowerCase()) : -1;
    if (cols[key] >= 0 || (!name && key === 'system')) continue;
    if (required.includes(key)) fail('The column "' + (name || key) + '" (' + key + ') is not in row ' + profile.headerRow + ' of the file. Headers found: ' + headerList(header) + '.');
    if (name) warnings.push('The column "' + name + '" (' + key + ') is not in the file; it is left empty.');
  }
  if (cols.system < 0 && !clip(fallbackSystem, 100)) fail('Choose the system this report is for.');

  const match = productMatcher(products), dropped = new Set(), dupes = [], systems = new Map();
  const used = new Set(Object.values(cols));
  // Wide files: every other named column is a product; match each header once.
  const productCols = long ? [] : header.map((h, i) => ({ i, h, tracked: h && !used.has(i) ? match(h) : null })).filter(c => c.h && !used.has(c.i));
  let skipped = 0;
  for (const r of rows) {
    const sys = clip(cols.system >= 0 ? r[cols.system] : fallbackSystem, 100), server = clip(r[cols.server], 100);
    if (!sys || !server) { skipped++; continue; }
    // Names match without case elsewhere, so "Alpha" and "ALPHA" are one system (and servers likewise); the first spelling names it.
    const servers = (systems.get(sys.toLowerCase()) ?? systems.set(sys.toLowerCase(), { name: sys, servers: new Map() }).get(sys.toLowerCase())).servers, key = server.toLowerCase();
    const s = servers.get(key) ?? servers.set(key, { name: server, site: '', os: '', products: {} }).get(key);
    if (cols.site >= 0) s.site ||= clip(r[cols.site], 60);
    if (cols.os >= 0) s.os ||= clip(r[cols.os], 100);
    const found = long ? [[clip(r[cols.product], 200), null, r[cols.version]]] : productCols.map(c => [c.h, c.tracked, r[c.i]]);
    for (const [name, known, raw] of found) {
      const version = clip(raw, 60);
      if (!name || !version) continue;
      const tracked = long ? match(name) : known;
      if (!tracked) { dropped.add(name); continue; }
      const prev = s.products[tracked];
      if (prev === undefined) s.products[tracked] = version;
      else if (!prev.split(' / ').includes(version)) { s.products[tracked] = prev + ' / ' + version; dupes.push(server + ': ' + tracked + ' ' + s.products[tracked]); }
    }
  }
  return {
    rows: rows.length, skipped,
    dropped: [...dropped].sort().slice(0, 300), droppedCount: dropped.size,
    warnings: [...warnings, ...(skipped ? [skipped + ' row(s) without a server' + (cols.system >= 0 ? ' or system' : '') + ' were skipped.'] : []), ...dupes.slice(0, 50).map(d => 'Found twice with different versions — ' + d + '.')],
    systems: [...systems.values()].map(({ name, servers }) => ({ name, servers: [...servers.values()].sort(byName) }))
  };
}

/** Change records from the last snapshot to a new one. A server missing from the new report is removed. Names match without case. */
export function diffServers(before = [], after = []) {
  const out = [], old = new Map(before.map(s => [s.name.toLowerCase(), s])), now = new Set(after.map(s => s.name.toLowerCase()));
  for (const s of after) {
    const o = old.get(s.name.toLowerCase());
    if (!o) out.push({ kind: 'server-added', server: s.name });
    const from = o?.products ?? {};
    for (const product of new Set([...Object.keys(from), ...Object.keys(s.products)])) {
      const a = from[product], b = s.products[product];
      if (a === b) continue;
      out.push({ kind: a === undefined ? 'product-added' : b === undefined ? 'product-removed' : 'version-changed', server: s.name, product, ...(a !== undefined && { from: a }), ...(b !== undefined && { to: b }) });
    }
  }
  for (const o of before) if (!now.has(o.name.toLowerCase())) out.push({ kind: 'server-removed', server: o.name });
  return out;
}

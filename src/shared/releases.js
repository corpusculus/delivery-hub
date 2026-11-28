// Release lists (from JFrog, by web trigger or upload) and the marks systems get for running behind them.
import { parseCsv, sniffDelimiter } from './csv.js';
import { productMatcher, MAX_BYTES, MAX_ROWS } from './import.js';
import { compareVersions, changeLevel } from './version.js';
import { UserError, MARKS } from './validate.js';

// Newest versions kept per product: enough history for a system years behind, small enough for one storage key.
export const KEEP = 150;
const fail = msg => { throw new UserError(msg); };
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

/**
 * A CSV with the columns Product, Version, Released (any order, any case; Released is a date or ISO time).
 * Product names match tracked products like report software does. A version listed twice keeps its earliest date.
 */
export function readReleases(text, products) {
  text = String(text ?? '');
  if (new TextEncoder().encode(text).length > MAX_BYTES) fail('The file is larger than 5 MB.');
  const all = parseCsv(text, sniffDelimiter(text));
  const header = (all[0] ?? []).map(h => h.trim().toLowerCase()), rows = all.slice(1).filter(r => r.some(c => c.trim()));
  if (rows.length > MAX_ROWS) fail('The file has ' + rows.length + ' rows; at most ' + MAX_ROWS + ' are read.');
  const [p, v, d] = ['product', 'version', 'released'].map(c => {
    const i = header.indexOf(c);
    return i >= 0 ? i : fail('The column "' + c + '" is not in the first row. A release list has the columns Product, Version, Released. Found: ' + (header.filter(Boolean).join(', ') || 'none') + '.');
  });
  const match = productMatcher(products), found = {}, unknown = new Set();
  let skipped = 0;
  for (const r of rows) {
    const name = clip(r[p], 200), product = match(name), version = clip(r[v], 60), at = Date.parse(clip(r[d], 40));
    if (!product) { if (name) unknown.add(name); continue; }
    if (!version || Number.isNaN(at)) { skipped++; continue; }
    const versions = (found[product] ??= new Map());
    versions.set(version, Math.min(at, versions.get(version) ?? Infinity));
  }
  if (!Object.keys(found).length) fail('No row names a tracked product' + (unknown.size ? ' (found: ' + [...unknown].slice(0, 10).join(', ') + ')' : '') + '.');
  return {
    products: Object.fromEntries(Object.entries(found).map(([name, m]) => [name, [...m].sort((a, b) => compareVersions(b[0], a[0])).slice(0, KEEP).map(([version, at]) => ({ version, at: new Date(at).toISOString() }))])),
    unknown: [...unknown].sort().slice(0, 50), skipped
  };
}

/**
 * The most serious mark the rules give an installed version, or null: { mark, level, version, days }.
 * Every newer release counts by its kind of step from `installed`; ties go to the release out longest.
 */
export function behind(installed, releases, rules, now = Date.now()) {
  let best = null;
  for (const r of releases ?? []) {
    if (compareVersions(r.version, installed) <= 0) continue;
    const level = changeLevel(installed, r.version), rule = rules[level], days = Math.floor((now - Date.parse(r.at)) / 86400000);
    if (!rule || rule.mark === 'off' || days < rule.days) continue;
    const rank = MARKS.indexOf(rule.mark), bestRank = best ? MARKS.indexOf(best.mark) : -1;
    if (rank > bestRank || (rank === bestRank && days > best.days)) best = { mark: rule.mark, level, version: r.version, days };
  }
  return best;
}

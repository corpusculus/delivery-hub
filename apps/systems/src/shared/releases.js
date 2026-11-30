// Release lists (from JFrog, by web trigger or upload) and the marks systems get for running behind them.
import { productMatcher, readTable, headerList } from './import.js';
import { compareVersions, changeLevel, isPreRelease } from './version.js';
import { fail, clip, MARKS } from './validate.js';

// Newest versions kept per product: marks only use releases newer than the installed one, and 40 products share one storage key.
export const KEEP = 60;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * A CSV with the columns Product, Version, Released (any order, any case; Released is YYYY-MM-DD or an ISO time, as JFrog writes it).
 * Product names match tracked products like report software does. A version listed twice keeps its earliest date.
 */
export function readReleases(text, products) {
  const table = readTable(text, 'auto'), header = table.header.map(h => h.toLowerCase()), rows = table.rows;
  const [p, v, d] = ['product', 'version', 'released'].map(c => {
    const i = header.indexOf(c);
    return i >= 0 ? i : fail('The column "' + c + '" is not in the first row. A release list has the columns Product, Version, Released. Found: ' + headerList(header) + '.');
  });
  const match = productMatcher(products), found = {}, unknown = new Set(), bad = [];
  let skipped = 0;
  for (const r of rows) {
    // Only ISO dates: Date.parse also reads 01/02/2026 (as 2 January, local time) and refuses 15.01.2026.
    const name = clip(r[p], 200), product = match(name), version = clip(r[v], 60), raw = clip(r[d], 40), at = ISO_DATE.test(raw) ? Date.parse(raw) : NaN;
    if (!product) { if (name) unknown.add(name); continue; }
    if (!version || Number.isNaN(at)) { if (skipped++ < 5) bad.push(name + ' ' + version + ' (' + (raw || 'no date') + ')'); continue; }
    const versions = (found[product] ??= new Map());
    versions.set(version, Math.min(at, versions.get(version) ?? Infinity));
  }
  if (!Object.keys(found).length && skipped) fail('No row has a version and a Released date as YYYY-MM-DD. Skipped: ' + bad.join('; ') + (skipped > bad.length ? ' and ' + (skipped - bad.length) + ' more' : '') + '.');
  if (!Object.keys(found).length) fail('No row names a tracked product' + (unknown.size ? ' (found: ' + [...unknown].slice(0, 10).join(', ') + ')' : '') + '.');
  return {
    products: Object.fromEntries(Object.entries(found).map(([name, m]) => [name, [...m].sort((a, b) => compareVersions(b[0], a[0])).slice(0, KEEP).map(([version, at]) => ({ version, at: new Date(at).toISOString() }))])),
    unknown: [...unknown].sort().slice(0, 50), skipped
  };
}

/**
 * The most serious mark the rules give an installed version, or null: { mark, level, version, days }.
 * Every newer release counts by its kind of step from `installed`; ties go to the release out longest. Pre-releases do not count.
 */
export function behind(installed, releases, rules, now = Date.now()) {
  let best = null;
  for (const r of releases ?? []) {
    if (isPreRelease(r.version) || compareVersions(r.version, installed) <= 0) continue;
    const level = changeLevel(installed, r.version), rule = rules[level], days = Math.floor((now - Date.parse(r.at)) / 86400000);
    if (!rule || rule.mark === 'off' || days < rule.days) continue;
    const rank = MARKS.indexOf(rule.mark), bestRank = best ? MARKS.indexOf(best.mark) : -1;
    if (rank > bestRank || (rank === bestRank && days > best.days)) best = { mark: rule.mark, level, version: r.version, days };
  }
  return best;
}

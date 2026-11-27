// Version comparison for sorting, min–max ranges and the "older than" filter.
// 4.10.2-rc1 → 4, 10, 2, "rc", 1. Numbers compare as numbers, a missing part counts as 0,
// a text part (pre-release) sorts before the release, and values without digits compare as text.

const parts = v => String(v).toLowerCase().match(/\d+|[a-z]+/g) ?? [];
const isNum = p => /^\d/.test(p);

export function compareVersions(a, b) {
  a = String(a ?? '').trim(); b = String(b ?? '').trim();
  if (!/\d/.test(a) || !/\d/.test(b)) return a.localeCompare(b);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) { if (!isNum(y)) return 1; if (Number(y) !== 0) return -1; continue; }
    if (y === undefined) { if (!isNum(x)) return -1; if (Number(x) !== 0) return 1; continue; }
    if (isNum(x) && isNum(y)) { const d = Number(x) - Number(y); if (d) return Math.sign(d); continue; }
    if (isNum(x) !== isNum(y)) return isNum(x) ? 1 : -1;
    const t = x.localeCompare(y); if (t) return t;
  }
  return 0;
}

/** [lowest, highest] of versions; a cell holding two versions ("4.1 / 4.2") counts both. */
export function versionRange(values) {
  const all = values.flatMap(v => String(v).split(' / ')).filter(Boolean).sort(compareVersions);
  return all.length ? [all[0], all[all.length - 1]] : null;
}

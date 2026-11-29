// Version comparison for sorting, min–max ranges, the "older than" filter and the behind-release marks.
// 3.8.3.567 CU8 → 3, 8, 3, 567, "cu", 8. Numbers compare as numbers and a missing part counts as 0. A text part is a
// pre-release (alpha, beta, rc, …: before the release) or an update (CU8, SP2, 8u202: after it). Values without digits compare as text.

// A prefix before the first digit ("v5.2", "Release 5.2") is not part of the version.
const parts = v => String(v).toLowerCase().replace(/^\D+(?=\d)/, '').match(/\d+|[a-z]+/g) ?? [];
const isNum = p => /^\d/.test(p);
const isPre = p => /^(alpha|beta|rc|cr|pre|preview|dev|snapshot|milestone|ea)$/.test(p); // not bare a, b, m: OpenSSL 1.1.1b is a patch
export const isPreRelease = v => parts(v).some(isPre);

export function compareVersions(a, b) {
  a = String(a ?? '').trim(); b = String(b ?? '').trim();
  if (!/\d/.test(a) || !/\d/.test(b)) return a.localeCompare(b);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined || y === undefined) {
      // `sign` is how `a` compares when the extra part is an update; a pre-release turns it round.
      const extra = x ?? y, sign = x === undefined ? -1 : 1;
      if (isNum(extra)) { if (Number(extra) !== 0) return sign; continue; }
      return isPre(extra) ? -sign : sign;
    }
    if (isNum(x) && isNum(y)) { const d = Number(x) - Number(y); if (d) return Math.sign(d); continue; }
    if (isNum(x) !== isNum(y)) return isNum(x) ? 1 : -1;
    if (isPre(x) !== isPre(y)) return isPre(x) ? -1 : 1;
    const t = x.localeCompare(y); if (t) return t;
  }
  return 0;
}

/** [lowest, highest] of versions; a cell holding two versions ("4.1 / 4.2") counts both. */
export function versionRange(values) {
  const all = values.flatMap(v => String(v).split(' / ')).filter(Boolean).sort(compareVersions);
  return all.length ? [all[0], all[all.length - 1]] : null;
}

/**
 * What kind of step leads from one version to another; the first part that differs decides:
 * 3.8 → 3.9 'release', 3.8.3 → 3.8.4 'sp' (service pack), 3.8.3.567 → 3.8.3.570 'hotfix', 3.8.3.567 → 3.8.3.567 CU9 'cu'.
 * A text part decides by its name: SP (5.0 → 5.0 SP1, SP1 → SP2) is 'sp', any other update (CU, 8u202) is 'cu'.
 * Leaving a pre-release (5.2.0-rc2 → 5.2.0) counts as a release.
 */
export function changeLevel(from, to) {
  const pa = parts(from), pb = parts(to);
  let text = null; // the last shared text part: after "cu", CU8 → CU9 is still a critical update
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    if (x === y || (isNum(x) && isNum(y) && Number(x) === Number(y))) { if (!isNum(x)) text = x; continue; }
    if (isPre(x) || isPre(y) || (text && isPre(text))) return 'release';
    const kind = [y, x, text].find(p => p && !isNum(p));
    if (kind) return kind === 'sp' ? 'sp' : 'cu';
    return i < 2 ? 'release' : i === 2 ? 'sp' : 'hotfix';
  }
  return null;
}

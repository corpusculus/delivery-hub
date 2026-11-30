// Delivery Hub Systems backend. Storage and Jira are injected so the same code runs in Forge, in tests and in the local preview.
// Keys: 'settings', 'system:<id>', 'summary:<id>' (its entry in the list), 'log:<id>' (changes per import), 'imports' (recent imports),
// 'releases' (released versions per product), 'system-rev:<id>:N' (short-lived save claims).
import { readReport, diffServers } from './shared/import.js';
import { versionRange } from './shared/version.js';
import { readReleases, behind } from './shared/releases.js';
import * as demo from './shared/demo.js';
import { UserError, fail, defaultSettings, validateSettings, validateProfile, validateAttributes, systemName, slug } from './shared/validate.js';

const LOG_MAX = 1000;
const LOG_ENTRIES = 200;
const IMPORTS_MAX = 200;
const SYSTEMS_PER_FILE = 200;
// Forge storage holds about 240 KB per key; keep room for the save's own fields.
const KEY_LIMIT = 230 * 1024;
const RANK = { viewer: 1, editor: 2, admin: 3 };
const DENIED = {
  viewer: 'You are not in a group that may see the system inventory. Ask a Jira administrator.',
  editor: 'Only inventory editors can do this. Ask a Jira administrator to add you to an editor group.',
  admin: 'Only Jira administrators and app managers can change Delivery Hub Systems settings.'
};

const sizeOf = v => new TextEncoder().encode(JSON.stringify(v)).length;
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async text => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
/** Compares two hashes in time that does not depend on where they differ. */
const sameHash = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const RELEASES = 'Release list';
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

/** The list-page entry of a system: attributes, last import, and per product the lowest and highest version across servers. */
export function summarize(sys) {
  const names = [...new Set(sys.servers.flatMap(s => Object.keys(s.products)))];
  return {
    id: sys.id, name: sys.name, customer: sys.customer, environment: sys.environment, archived: sys.archived,
    lastImport: sys.lastImport ?? null, servers: sys.servers.length,
    products: Object.fromEntries(names.map(p => [p, versionRange(sys.servers.map(s => s.products[p]).filter(Boolean))]))
  };
}

/** Text values of a Jira field: single or multi select, cascading select (parent), text, labels. */
export const fieldValues = v => (Array.isArray(v) ? v : [v]).map(x => (typeof x === 'string' ? x : x?.value ?? x?.name ?? '')).map(s => String(s).trim()).filter(Boolean);

/**
 * @param store  { get, set, claim, list } — claim(key) is a create-only write: true for the first caller, false after;
 *               list(prefix) is the values of all keys that start with prefix.
 * @param jira   { names(ids), issueField(key, field), fields(), fieldOptions(field), triggerUrl() } or null in the local preview.
 */
export function createService({ store, jira }) {
  const settingsOf = async () => ({ ...defaultSettings(), ...(await store.get('settings')) });
  // 'systems' held the whole list before each system got its own summary key; read it so older installs keep their list.
  const systemsOf = async () => ({ ...(await store.get('systems'))?.systems, ...Object.fromEntries((await store.list('summary:')).map(s => [s.id, s])) });
  const findSystem = (systems, name) => Object.values(systems).find(s => s.name.toLowerCase() === String(name).trim().toLowerCase());

  /** The caller's role: Jira admins and app managers are admins; editor groups edit; viewer groups (or everyone, when none are set) view. */
  async function roleOf(ctx, settings) {
    if (settings.managers.includes(ctx.accountId) || await ctx.isAdmin()) return 'admin';
    const mine = settings.editorGroups.length || settings.viewerGroups.length || settings.managerGroups.length ? new Set(await ctx.groups()) : new Set();
    if (settings.managerGroups.some(g => mine.has(g))) return 'admin';
    if (settings.editorGroups.some(g => mine.has(g))) return 'editor';
    return !settings.viewerGroups.length || settings.viewerGroups.some(g => mine.has(g)) ? 'viewer' : null;
  }
  async function need(ctx, level) {
    const settings = await settingsOf(), role = await roleOf(ctx, settings);
    if ((RANK[role] ?? 0) < RANK[level]) fail(DENIED[level], 'forbidden');
    return { settings, role };
  }

  /** Display names for account ids; the web trigger has none. */
  async function withNames(items) {
    const ids = [...new Set(items.map(i => i.by).filter(Boolean))];
    const names = ids.length && jira ? await jira.names(ids).catch(() => ({})) : {};
    return items.map(i => ({ ...i, byName: i.by ? names[i.by] ?? (jira ? 'A Jira user' : 'You') : 'Web trigger' }));
  }

  // ---- saving ----
  async function saveSystem(sys, baseRev) {
    const next = { ...sys, rev: baseRev + 1 };
    if (sizeOf(next) > KEY_LIMIT) fail(sys.name + ' is too large to store (' + plural(sys.servers.length, 'server') + '). Track fewer products.');
    if (!(await store.claim('system-rev:' + sys.id + ':' + next.rev))) fail('Someone else changed ' + sys.name + ' at the same moment. Reload and try again.', 'stale');
    await store.set('system:' + sys.id, next);
    await store.set('summary:' + sys.id, summarize(next));
    return next;
  }
  async function addLog(id, entry) {
    const log = [entry, ...((await store.get('log:' + id)) ?? [])], kept = [];
    let count = 0;
    // Both limits: imports without changes add no changes but still take room.
    for (const e of log) { if (kept.length >= LOG_ENTRIES || (kept.length && count + e.changes.length > LOG_MAX)) break; kept.push(e); count += e.changes.length; }
    if (kept[0].changes.length > LOG_MAX) kept[0] = { ...kept[0], changes: kept[0].changes.slice(0, LOG_MAX), more: kept[0].changes.length - LOG_MAX };
    await store.set('log:' + id, kept);
  }
  // shortcut: read-modify-write without a claim, so two imports finishing together can lose one troubleshooting entry; fine for a log.
  // Entries are trimmed to one key: the systems list to 10 names, then the oldest entries.
  async function recordImport(entry) {
    const systems = entry.systems.length > 10 ? [...entry.systems.slice(0, 10), '+' + (entry.systems.length - 10) + ' more'] : entry.systems;
    let size = 2;
    const list = [{ ...entry, systems }, ...((await store.get('imports')) ?? [])].slice(0, IMPORTS_MAX).filter(e => {
      // An entry that does not fit is skipped; counting it would drop every older one too.
      const n = sizeOf(e) + 1;
      if (size + n > KEY_LIMIT) return false;
      size += n;
      return true;
    });
    await store.set('imports', list);
  }

  // ---- import ----
  const profileOf = (settings, name) => (name ? settings.profiles.find(p => p.name === name) ?? fail('There is no import profile named "' + String(name).slice(0, 60) + '".') : settings.profiles[0] ?? fail('Add an import profile in Delivery Hub Systems settings first.'));

  /** Reads a report and compares it with the stored systems. Nothing is saved. */
  async function analyse(input, settings) {
    const profile = profileOf(settings, input.profile);
    const report = readReport(input.csv, profile, settings.products, input.system ? systemName(input.system) : '');
    if (!report.systems.length) fail('The file has no servers. Check the profile\'s header row and columns.');
    // A renamed product in the reporting tool would otherwise clear every version.
    if (report.droppedCount && !report.systems.some(s => s.servers.some(v => Object.keys(v.products).length))) fail('No software in the file matches a tracked product. Check the match names of the tracked products.');
    if (report.systems.length > SYSTEMS_PER_FILE) fail('The file names ' + report.systems.length + ' systems; at most ' + SYSTEMS_PER_FILE + ' are read at once.');
    const stored = await systemsOf();
    const systems = await Promise.all(report.systems.map(async s => {
      const known = findSystem(stored, s.name), current = known ? await store.get('system:' + known.id) : null;
      return { name: known?.name ?? s.name, id: known?.id ?? null, archived: !!known?.archived, rev: current?.rev ?? 0, current, servers: s.servers, changes: diffServers(current?.servers, s.servers) };
    }));
    return { profile: profile.name, report, systems };
  }

  /** Stores an analysed report: each system with its summary and change log, and an imports entry. */
  async function save(a, { by, source, file, at = new Date().toISOString() }) {
    const importId = at + '-' + hex(crypto.getRandomValues(new Uint8Array(4)));
    const ids = new Set(Object.keys(await systemsOf()));
    // New ids first, then the systems in parallel: each has its own keys, and one by one a big file runs out of time.
    const todo = a.systems.map(s => {
      if (s.current) return [s, s.current];
      let id = slug(s.name);
      for (let n = 2; ids.has(id); n++) id = slug(s.name) + '-' + n;
      ids.add(id);
      return [s, { id, name: s.name, customer: '', environment: 'other', notes: '', archived: false, rev: 0 }];
    });
    // allSettled: when one system fails, the others still finish and the imports entry names those that were saved.
    const settled = await Promise.allSettled(todo.map(async ([s, sys]) => {
      const next = await saveSystem({ ...sys, servers: s.servers, lastImport: { at, by, source, file, profile: a.profile, servers: s.servers.length, rows: a.report.rows, changes: s.changes.length } }, s.rev);
      await addLog(next.id, { id: importId, at, by, source, file, changes: s.changes });
      return next;
    }));
    const saved = settled.filter(r => r.status === 'fulfilled').map(r => r.value), failed = settled.find(r => r.status === 'rejected');
    const servers = saved.reduce((n, s) => n + s.servers.length, 0), changes = saved.reduce((n, s) => n + s.lastImport.changes, 0);
    if (saved.length) await recordImport({ at, by, source, file, profile: a.profile, systems: saved.map(s => s.name), ok: true, result: plural(servers, 'server') + ', ' + plural(changes, 'change') });
    if (failed) throw failed.reason;
    return { systems: saved.map(s => ({ id: s.id, name: s.name })), servers, changes };
  }

  async function setAttributes(id, attributes) {
    const sys = (await store.get('system:' + String(id))) ?? fail('This system is not in the inventory.', 'missing');
    await saveSystem({ ...sys, ...attributes }, sys.rev);
  }

  const refused = (by, source, input, e) => recordImport({ at: new Date().toISOString(), by, source, file: String(input.file ?? '').slice(0, 200), profile: String(input.profile ?? '').slice(0, 100), systems: input.system ? [String(input.system).slice(0, 100)] : [], ok: false, error: String(e.message).slice(0, 1000) }).catch(() => {});

  // ---- releases ----
  /** Stores a release list. Products in the list replace their stored versions; the others keep theirs. */
  // shortcut: read-modify-write without a claim, so two lists saved at the same moment can lose one; the next nightly list repairs it.
  async function saveReleases(settings, csv, { by, source, file }) {
    const r = readReleases(csv, settings.products), prev = (await store.get('releases')) ?? { products: {} };
    const next = { updated: new Date().toISOString(), products: { ...prev.products, ...r.products } };
    if (sizeOf(next) > KEY_LIMIT) fail('The release list is too large to store. Send fewer versions per product.');
    await store.set('releases', next);
    const versions = Object.values(r.products).reduce((n, v) => n + v.length, 0);
    const result = plural(Object.keys(r.products).length, 'product') + ', ' + plural(versions, 'version') + (r.unknown.length ? '; not tracked: ' + r.unknown.slice(0, 5).join(', ') : '') + (r.skipped ? '; ' + plural(r.skipped, 'row') + ' without a version or a YYYY-MM-DD date' : '');
    await recordImport({ at: next.updated, by, source, file, profile: '', systems: [RELEASES], ok: true, result });
    return { products: Object.keys(r.products), versions, unknown: r.unknown, skipped: r.skipped };
  }
  /** Marks per product and installed version: { [product]: { [version]: { mark, level, version, days } } }. */
  async function behindOf(settings, pairs) {
    const releases = (await store.get('releases'))?.products ?? {}, out = {}, seen = new Set();
    for (const [p, v] of pairs) {
      if (!v || !releases[p] || seen.has(p + '\n' + v)) continue;
      seen.add(p + '\n' + v);
      const mark = behind(v, releases[p], settings.behind);
      if (mark) (out[p] ??= {})[v] = mark;
    }
    return out;
  }
  const lowest = summaries => summaries.flatMap(s => Object.entries(s.products).map(([p, r]) => [p, r?.[0]]));

  // ---- requests from the UI ----
  const api = {
    /** Everything the list page needs. */
    async boot(ctx) {
      const { settings, role } = await need(ctx, 'viewer');
      const systems = Object.values(await systemsOf());
      return { role, products: settings.products.map(p => p.name), profiles: settings.profiles.map(p => p.name), staleDays: settings.staleDays, systems, behind: await behindOf(settings, lowest(systems)) };
    },
    async system(ctx, { id }) {
      const { settings, role } = await need(ctx, 'viewer');
      const sys = (await store.get('system:' + String(id))) ?? fail('This system is not in the inventory.', 'missing');
      const log = await withNames((await store.get('log:' + sys.id)) ?? []);
      const [lastImport] = sys.lastImport ? await withNames([sys.lastImport]) : [null];
      const behind = await behindOf(settings, sys.servers.flatMap(x => Object.entries(x.products).map(([p, v]) => [p, versionRange([v])?.[0]])));
      return { role, products: settings.products.map(p => p.name), profiles: settings.profiles.map(p => p.name), staleDays: settings.staleDays, system: { ...sys, lastImport }, log, behind };
    },
    async previewImport(ctx, input) {
      const { settings } = await need(ctx, 'editor');
      const a = await analyse(input, settings);
      const { rows, dropped, droppedCount, warnings } = a.report;
      return {
        profile: a.profile, rows, dropped, droppedCount, warnings,
        systems: a.systems.map(s => ({ name: s.name, id: s.id, archived: s.archived, rev: s.rev, servers: s.servers.length, changeCount: s.changes.length, changes: s.changes.slice(0, 30) })) // the dialog lists a few; changeCount has the total
      };
    },
    /** Saves an import the editor previewed. Refuses when a system changed since the preview (`base`: name → revision). */
    async importReport(ctx, input) {
      const { settings } = await need(ctx, 'editor');
      try {
        const a = await analyse(input, settings), create = new Set((input.create ?? []).map(n => String(n).toLowerCase()));
        for (const s of a.systems) {
          if (!s.id && !create.has(s.name.toLowerCase())) fail(s.name + ' is not in the inventory. Preview again and choose to create it.');
          if ((input.base?.[s.name] ?? 0) !== s.rev) fail('The inventory of ' + s.name + ' changed since the preview. Preview again.', 'stale');
        }
        return await save(a, { by: ctx.accountId, source: 'upload', file: String(input.file ?? '').slice(0, 200) });
      } catch (e) {
        if (e instanceof UserError) await refused(ctx.accountId, 'upload', input, e);
        throw e;
      }
    },
    async saveAttributes(ctx, { id, ...input }) {
      await need(ctx, 'editor');
      await setAttributes(id, validateAttributes(input));
      return { ok: true };
    },
    /** Systems are archived, never deleted: their history stays. */
    async archive(ctx, { id, archived }) {
      await need(ctx, 'editor');
      await setAttributes(id, { archived: !!archived });
      return { ok: true };
    },
    /** The ticket panel: the systems named in the ticket's System field. The issue comes from Forge's context. */
    async issue(ctx) {
      const { settings } = await need(ctx, 'viewer');
      if (!settings.systemField) return { state: 'no-field' };
      if (!ctx.issueKey) fail('Open this panel on a Jira issue.');
      const names = fieldValues(await jira.issueField(ctx.issueKey, settings.systemField));
      if (!names.length) return { state: 'empty' };
      const stored = await systemsOf(), systems = names.slice(0, 10).map(name => ({ name, entry: findSystem(stored, name) ?? null }));
      return { state: 'ok', products: settings.products.map(p => p.name), staleDays: settings.staleDays, systems, behind: await behindOf(settings, lowest(systems.map(s => s.entry).filter(Boolean))) };
    },

    // ---- admin ----
    async getSettings(ctx) {
      const { settings } = await need(ctx, 'admin');
      const { tokenHash, ...rest } = settings;
      const releases = (await store.get('releases')) ?? { products: {} };
      return {
        settings: rest, managerNames: rest.managers.length && jira ? await jira.names(rest.managers).catch(() => ({})) : {}, empty: !Object.keys(await systemsOf()).length, hasToken: !!tokenHash, triggerUrl: jira ? await jira.triggerUrl().catch(() => '') : '', imports: await withNames((await store.get('imports')) ?? []),
        releases: { updated: releases.updated ?? null, products: Object.fromEntries(Object.entries(releases.products).map(([p, v]) => [p, { count: v.length, newest: v[0] ?? null }])) }
      };
    },
    /** A release list uploaded by an admin: the same CSV the web trigger takes with ?releases=1. */
    async importReleases(ctx, { csv, file }) {
      const { settings } = await need(ctx, 'admin');
      const input = { system: RELEASES, file: String(file ?? '').slice(0, 200) };
      try { return await saveReleases(settings, csv, { by: ctx.accountId, source: 'upload', file: input.file }); } catch (e) {
        if (e instanceof UserError) await refused(ctx.accountId, 'upload', input, e);
        throw e;
      }
    },
    async saveSettings(ctx, { settings: input }) {
      const { settings: prev } = await need(ctx, 'admin');
      await store.set('settings', validateSettings(input, prev));
      return { ok: true };
    },
    /** Demo systems for trying Delivery Hub Systems out. Only into an empty inventory; replaces tracked products and import profiles. */
    async loadDemo(ctx) {
      const { settings: prev } = await need(ctx, 'admin');
      if (Object.keys(await systemsOf()).length) fail('Demo data loads only into an empty inventory.');
      const settings = { ...prev, products: demo.PRODUCTS, profiles: demo.PROFILES };
      await store.set('settings', settings);
      for (const [csv, daysAgo] of [[demo.FIRST, 47], [demo.SECOND, 3]])
        await save(await analyse({ csv }, settings), { by: ctx.accountId, source: 'upload', file: 'demo-report.csv', at: new Date(Date.now() - daysAgo * 86400000).toISOString() });
      for (const [id, a] of Object.entries(demo.ATTRIBUTES)) await setAttributes(id, a);
      await saveReleases(settings, demo.releases(), { by: ctx.accountId, source: 'upload', file: 'demo-releases.csv' });
      return { ok: true };
    },
    /** A new web trigger token. Shown once; only its hash is stored, so the old token stops working. */
    async newToken(ctx) {
      const { settings } = await need(ctx, 'admin');
      const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      await store.set('settings', { ...settings, tokenHash: await sha256(token) });
      return { token };
    },
    /** How a file would be read with an unsaved profile. Nothing is stored. */
    async testProfile(ctx, { csv, profile, system }) {
      const { settings } = await need(ctx, 'admin');
      const r = readReport(csv, validateProfile(profile), settings.products, system ? systemName(system) : 'Test system');
      return { ...r, systems: r.systems.slice(0, 20).map(s => ({ name: s.name, serverCount: s.servers.length, servers: s.servers.slice(0, 15) })) };
    },
    async jiraFields(ctx) {
      await need(ctx, 'admin');
      return { fields: jira ? (await jira.fields()).filter(f => f.custom).map(f => ({ id: f.id, name: f.name })).sort((a, b) => a.name.localeCompare(b.name)) : [] };
    },
    /** Field options with no system, and systems with no field option: mismatches that leave ticket panels empty. */
    async fieldCheck(ctx) {
      const { settings } = await need(ctx, 'admin');
      if (!settings.systemField) fail('Choose and save the System field first.');
      const options = (await jira.fieldOptions(settings.systemField)).map(o => String(o).trim()), lower = new Set(options.map(o => o.toLowerCase()));
      const stored = await systemsOf();
      return {
        optionsWithoutSystem: options.filter(o => !findSystem(stored, o)),
        systemsWithoutOption: Object.values(stored).filter(s => !s.archived && !lower.has(s.name.toLowerCase())).map(s => s.name)
      };
    }
  };

  async function handle(name, ctx, payload) {
    if (!Object.hasOwn(api, name)) return { error: 'Unknown request.' };
    try {
      return await api[name](ctx, payload ?? {});
    } catch (e) {
      if (e instanceof UserError) return { error: e.message, code: e.code };
      console.error(name, e);
      return { error: 'Something went wrong. Try again, or ask an admin to check the app logs.' };
    }
  }

  /**
   * Automatic import: POST <url>?system=Alpha&profile=Inventory%20tool, Authorization: Bearer <token>, body = CSV.
   * Systems are created by people, so an unknown system name is refused instead of creating a typo.
   */
  async function webImport({ token, system, profile, csv }) {
    return web(token, { csv, profile, system }, async settings => {
      const a = await analyse({ csv, profile, system }, settings), unknown = a.systems.filter(s => !s.id).map(s => s.name);
      if (unknown.length) fail('Not in the inventory: ' + unknown.join(', ') + '. Upload a report for a new system once in Jira; later reports can come here.');
      const r = await save(a, { by: null, source: 'webtrigger', file: '' });
      return { system: r.systems.map(s => s.name).join(', '), servers: r.servers, changes: r.changes };
    });
  }
  /** Release list: POST <url>?releases=1, same token, body = CSV with Product, Version, Released. */
  async function webReleases({ token, csv }) {
    return web(token, { system: RELEASES }, settings => saveReleases(settings, csv, { by: null, source: 'webtrigger', file: '' }));
  }
  async function web(token, input, run) {
    const settings = await settingsOf();
    if (!settings.tokenHash || !token || !sameHash(await sha256(String(token)), settings.tokenHash)) return { status: 401, body: { ok: false, error: 'Missing or wrong token.' } };
    try {
      return { status: 200, body: { ok: true, ...(await run(settings)) } };
    } catch (e) {
      const known = e instanceof UserError;
      if (!known) console.error('web trigger', e);
      const error = known ? e.message : 'The import failed. Ask an admin to check the app logs.';
      await refused(null, 'webtrigger', input, { message: error });
      return { status: known ? (e.code === 'stale' ? 409 : 400) : 500, body: { ok: false, error } };
    }
  }

  return { handle, webImport, webReleases };
}

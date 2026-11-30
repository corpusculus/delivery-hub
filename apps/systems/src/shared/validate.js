// Validation of untrusted input: settings and system attributes. Unknown fields are dropped.

export class UserError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
export const fail = (msg, code) => { throw new UserError(msg, code); };
export const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const str = (v, max, label, required = false) => {
  const s = String(v ?? '').trim();
  if (required && !s) fail(label + ' is required.');
  if (s.length > max) fail(label + ' must be at most ' + max + ' characters.');
  return s;
};
const list = (v, max, label) => {
  if (!Array.isArray(v)) fail(label + ' must be a list.');
  if (v.length > max) fail('At most ' + max + ' ' + label.toLowerCase() + ' are supported.');
  return v;
};
const unique = (items, label) => {
  const seen = new Set();
  for (const i of items) { const k = i.name.toLowerCase(); if (seen.has(k)) fail('Two ' + label + ' are named "' + i.name + '".'); seen.add(k); }
  return items;
};

export const ENVIRONMENTS = ['production', 'test', 'other'];
export const SHAPES = ['long', 'wide'];
export const DELIMITERS = ['auto', ',', ';', 'tab'];
export const COLUMNS = ['system', 'server', 'product', 'version', 'site', 'os'];
/** Kinds of newer release (see changeLevel) and the marks a rule can give, mildest first. */
export const LEVELS = ['release', 'sp', 'hotfix', 'cu'];
export const MARKS = ['off', 'notice', 'warn', 'alert'];

export function defaultSettings() {
  return {
    products: [],
    profiles: [{ name: 'Inventory tool', shape: 'long', delimiter: 'auto', headerRow: 1, columns: { system: '', server: 'Server', product: 'Product', version: 'Version', site: 'Site', os: 'OS' } }],
    viewerGroups: [], editorGroups: [], managers: [], managerGroups: [], systemField: '', staleDays: 30, tokenHash: '',
    // A system is marked when a newer release of this kind has been out at least `days`.
    behind: { release: { mark: 'notice', days: 180 }, sp: { mark: 'warn', days: 90 }, hotfix: { mark: 'warn', days: 30 }, cu: { mark: 'alert', days: 7 } }
  };
}

export function validateProfile(p, i = 0) {
  const label = 'Import profile ' + (i + 1);
  const shape = SHAPES.includes(p?.shape) ? p.shape : fail(label + ': choose long or wide.');
  const columns = Object.fromEntries(COLUMNS.map(c => [c, str(p?.columns?.[c], 100, label + ' ' + c + ' column')]));
  if (!columns.server) fail(label + ': the server column is required.');
  if (shape === 'long' && (!columns.product || !columns.version)) fail(label + ': a long profile needs product and version columns.');
  const headerRow = Number(p?.headerRow);
  if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > 50) fail(label + ': the header row must be a whole number from 1 to 50.');
  return { name: str(p?.name, 60, label + ' name', true), shape, delimiter: DELIMITERS.includes(p?.delimiter) ? p.delimiter : 'auto', headerRow, columns };
}

/** Settings from the admin page. The web trigger token hash is never taken from input. */
export function validateSettings(input, prev) {
  const s = input ?? {};
  const groups = (v, label, max = 20) => [...new Set(list(v ?? [], max, label).map(g => str(g, 100, label)).filter(Boolean))];
  // Account ids look like 5b10ac8d82e05b22cc7d4ef5 or 557058:f58131cb-b67d-43c7-b30d-6b58d40bd077.
  const managers = [...new Set(list(s.managers ?? [], 50, 'App managers').map(id => String(id ?? '').trim()).filter(Boolean))];
  for (const id of managers) if (!/^[\w:-]{1,128}$/.test(id)) fail('App managers: "' + id.slice(0, 60) + '" is not a Jira account id.');
  const staleDays = Number(s.staleDays);
  if (!Number.isInteger(staleDays) || staleDays < 1 || staleDays > 365) fail('Stale after must be a whole number of days from 1 to 365.');
  const systemField = String(s.systemField ?? '').trim();
  if (!/^(customfield_\d{1,10})?$/.test(systemField)) fail('Choose a custom field for System.');
  if (!s.profiles?.length) fail('Keep at least one import profile.');
  const behind = Object.fromEntries(LEVELS.map(l => {
    const r = s.behind?.[l] ?? defaultSettings().behind[l], days = Number(r.days);
    if (!MARKS.includes(r.mark)) fail('Choose a mark for every kind of release.');
    if (!Number.isInteger(days) || days < 0 || days > 3650) fail('Release rules: days must be whole numbers from 0 to 3650.');
    return [l, { mark: r.mark, days }];
  }));
  return {
    products: unique(list(s.products ?? [], 40, 'Tracked products').map((p, i) => ({ name: str(p?.name, 60, 'Product ' + (i + 1) + ' name', true), match: str(p?.match, 400, 'Product ' + (i + 1) + ' match names') })), 'products'),
    profiles: unique(list(s.profiles ?? [], 10, 'Import profiles').map(validateProfile), 'import profiles'),
    viewerGroups: groups(s.viewerGroups, 'Viewer groups'),
    editorGroups: groups(s.editorGroups, 'Editor groups'),
    managers, managerGroups: groups(s.managerGroups, 'App manager groups', 50),
    systemField, staleDays, behind,
    tokenHash: prev?.tokenHash ?? ''
  };
}

/** The attributes people edit on a system; everything else comes from the report. */
export function validateAttributes(input) {
  const env = input?.environment;
  return {
    customer: str(input?.customer, 100, 'Customer'),
    environment: ENVIRONMENTS.includes(env) ? env : fail('Choose an environment.'),
    notes: str(input?.notes, 500, 'Notes')
  };
}

export const systemName = v => str(v, 100, 'System name', true);
/** Stable id from a name: "Alpha Prod" → "alpha-prod". */
export const slug = name => String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'system';

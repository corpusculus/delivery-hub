// Site-wide planning data Jira has no place for: resource directory (rates, skills, absences), booking requests,
// templates and the portfolio. Kept in Forge storage. People are Jira users (account ids); everything else is checked here.
import { UserError } from './errors.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const isIso = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
const CHUNK = 150, CHUNK_SIZE = 200 * 1024;
export const MAX_DOC = 230 * 1024;
const utf8 = new TextEncoder();
/** Size of a value as Forge storage counts it: UTF-8 bytes of its JSON (č, ć, š, ž, đ take two). */
export const bytes = v => utf8.encode(JSON.stringify(v)).length;
export const text = (v, n) => String(v ?? '').trim().slice(0, n);
/** Site-wide documents are saved whole from the browser: a save must start from the revision stored now (documents stored before revisions are 0). */
const checkRev = (rev, stored, what) => { if (rev !== (stored ?? 0)) throw new UserError('Someone else changed the ' + what + ' meanwhile. Reload to see their changes, then make yours again.', 'stale'); };

/** Lists bigger than one storage value are split: key → { chunks, ...meta }, key:N → at most CHUNK items and about CHUNK_SIZE of JSON. */
function lists(store) {
  return {
    async get(k) { const meta = await store.get(k); if (!meta) return []; return (await Promise.all(Array.from({ length: meta.chunks }, (_, i) => store.get(k + ':' + i)))).flat().filter(Boolean); },
    async set(k, list, meta = {}) {
      const parts = [];
      let size = 0;
      for (const x of list) {
        const n = bytes(x) + 1;
        if (!parts.length || parts.at(-1).length >= CHUNK || size + n > CHUNK_SIZE) { parts.push([]); size = 2; }
        parts.at(-1).push(x); size += n;
      }
      // Checked before writing: a refused chunk after written ones would leave a mix of old and new.
      if (parts.some(p => bytes(p) > MAX_DOC)) throw new UserError('One entry is too large to store.');
      const old = (await store.get(k))?.chunks ?? 0, chunks = parts.length;
      for (let i = 0; i < chunks; i++) await store.set(k + ':' + i, parts[i]);
      for (let i = chunks; i < old; i++) await store.delete(k + ':' + i);
      await store.set(k, { ...meta, chunks });
    }
  };
}

export function checkResource(r) {
  const fail = m => { throw new UserError((r?.name ? r.name + ': ' : '') + m); };
  if (!r || !/^[\w:.-]{1,128}$/.test(String(r.id ?? ''))) fail('Each resource needs an id.');
  if (!text(r.name, 120)) fail('Each resource needs a name.');
  const units = r.units ?? 100;
  if (!(Number.isFinite(units) && units >= 0 && units <= 1000)) fail('Max units are 0 to 1000%.');
  const skills = Array.isArray(r.skills) ? r.skills : [], rates = Array.isArray(r.rates) ? r.rates : [], absences = Array.isArray(r.absences) ? r.absences : [];
  if (skills.length > 30 || !skills.every(s => text(s.skill, 40) && Number.isInteger(s.level) && s.level >= 1 && s.level <= 5)) fail('Skills need a name and a level from 1 to 5.');
  if (rates.length > 20 || !rates.every(x => isIso(x.from) && Number.isFinite(x.rate) && x.rate >= 0)) fail('Rates need a start date and an amount of zero or more.');
  if (absences.length > 300 || !absences.every(a => isIso(a.from) && isIso(a.to ?? a.from) && (a.to ?? a.from) >= a.from)) fail('Absences need a start and an end date.');
  return {
    id: String(r.id), name: text(r.name, 120), accountId: r.generic ? null : text(r.accountId ?? r.id, 128), generic: !!r.generic, role: text(r.role, 60), team: text(r.team, 60), units,
    skills: skills.map(s => ({ skill: text(s.skill, 40), level: s.level })), rates: rates.map(x => ({ from: x.from, rate: x.rate })).sort((a, b) => (a.from < b.from ? -1 : 1)),
    absences: absences.map(a => ({ from: a.from, to: a.to ?? a.from, reason: text(a.reason, 60) })), billable: r.billable !== false
  };
}

export function createOrg({ store, jira, setAvailable = async () => {} }) {
  const L = lists(store);
  const orgSettings = async () => (await store.get('org:settings')) ?? { managers: [], finance: [], portfolio: [] };
  const roles = async ctx => {
    const s = await orgSettings(), admin = await ctx.isSiteAdmin(), me = ctx.accountId;
    // Each role is people (account ids) or Jira groups; the caller's groups are read only when some role lists one.
    const anyGroup = [s.managerGroups, s.financeGroups, s.portfolioGroups].some(g => g?.length), mine = anyGroup && ctx.groups ? await ctx.groups() : [];
    const has = (ids, groups) => (ids ?? []).includes(me) || (groups ?? []).some(g => mine.includes(g));
    const manage = admin || has(s.managers, s.managerGroups), siteCosts = manage || has(s.finance, s.financeGroups);
    // A Jira project's admins see that project's costs, with the rates of the people planned in it only (costScope: 'project').
    const projectCosts = !siteCosts && !!ctx.projectId && !!ctx.canAdmin && (await ctx.canAdmin());
    return { siteAdmin: admin, manageResources: manage, seeCosts: siteCosts || projectCosts, ...(projectCosts ? { costScope: 'project' } : {}), managePortfolio: admin || has(s.portfolio, s.portfolioGroups) };
  };
  const need = async (ctx, what, msg) => { if (!(await roles(ctx))[what]) throw new UserError(msg); };
  /**
   * The app shows in the projects of the portfolio's programs only: projects that joined are marked (their plan tab turns on), projects that left are unmarked.
   * Compared with the projects marked before (org:available-projects), so projects already in programs are marked on the next save. A failed one is tried again then.
   */
  async function syncAvailable(nodes) {
    const now = [...new Set(nodes.flatMap(n => n.projects))].filter(id => /^\d+$/.test(id)), was = (await store.get('org:available-projects')) ?? [];
    const todo = [...now.filter(id => !was.includes(id)).map(id => [id, true]), ...was.filter(id => !now.includes(id)).map(id => [id, false])], failed = new Map();
    for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map(([id, on]) => setAvailable(id, on).catch(e => { console.error('setAvailable', id, e); failed.set(id, on); })));
    await store.set('org:available-projects', [...now.filter(id => failed.get(id) !== true), ...[...failed].filter(([, on]) => !on).map(([id]) => id)]);
    return failed.size ? { warning: 'The app could not be turned ' + [...new Set(failed.values())].map(on => (on ? 'on' : 'off')).join(' or ') + ' in ' + failed.size + ' projects; the next save tries again.' } : {};
  }
  /** Read-change-write of a shared list, one writer at a time (the claim expires on its own if a call dies): two edits at once never drop one. */
  const alone = async (key, fn) => {
    for (let i = 0; !(await store.claim(key + ':lock')); i++) {
      if (i >= 10) throw new UserError('Someone else is saving this right now. Try again in a moment.');
      await new Promise(r => setTimeout(r, 300));
    }
    try { return await fn(); } finally { await store.delete(key + ':lock'); }
  };
  /** App managers have a Jira admin's rights in this app: listed by account id or by Jira group. */
  const isAppManager = async ctx => {
    const s = await orgSettings(), groups = s.appManagerGroups ?? [];
    return (s.appManagers ?? []).includes(ctx.accountId) || (groups.length > 0 && !!ctx.groups && (await ctx.groups()).some(g => groups.includes(g)));
  };

  /** The directory as this caller may see it: rates for those who see costs; a project's admin only those of `used` (resource ids planned in the project). */
  async function directory(ctx, used = null) {
    const [r, resources, meta] = await Promise.all([roles(ctx), L.get('org:resources'), store.get('org:resources')]);
    const rated = x => r.seeCosts && (!r.costScope || !!used?.has(x.id));
    return { resources: resources.map(x => (rated(x) ? x : { ...x, rates: [] })), resourcesRev: meta?.rev ?? 0, roles: r };
  }

  const api = {
    async getOrg(ctx) {
      const settings = (await roles(ctx)).siteAdmin ? await orgSettings() : null;
      // Names for the access lists, so admins see people instead of account ids. A failed lookup only costs the names.
      const ids = settings ? [...new Set(['managers', 'finance', 'portfolio', 'appManagers'].flatMap(k => settings[k] ?? []))] : [];
      const names = ids.length ? await jira.userNames(ids).catch(e => { console.error('userNames', e); return {}; }) : {};
      return { ...(await directory(ctx)), settings, names, bookings: await L.get('org:bookings'), me: ctx.accountId };
    },
    async saveOrgSettings(ctx, { settings }) {
      await need(ctx, 'siteAdmin', 'Only Jira administrators and app managers choose who has access.');
      // Strict: a name or email typed instead of an account id would match nobody and silently keep someone out.
      const strict = (v, ok, msg, max = 50) => { if (v == null) return []; if (!Array.isArray(v) || v.length > max || !v.every(x => typeof x === 'string' && ok.test(x.trim()))) throw new UserError(msg); return [...new Set(v.map(x => x.trim()))]; };
      const people = (k, label, max = 200) => strict(settings?.[k], /^[\w:-]{1,128}$/, label + ' are up to ' + max + ' Jira account ids.', max);
      const groups = (k, label) => strict(settings?.[k], /^[^\u0000-\u001f]{1,255}$/, label + ' are up to 50 Jira group names.');
      const next = { managers: people('managers', 'Resource managers'), finance: people('finance', 'Finance viewers'), portfolio: people('portfolio', 'Portfolio managers'),
        appManagers: people('appManagers', 'App managers', 50), appManagerGroups: groups('appManagerGroups', 'App manager groups'),
        managerGroups: groups('managerGroups', 'Resource manager groups'), financeGroups: groups('financeGroups', 'Finance viewer groups'), portfolioGroups: groups('portfolioGroups', 'Portfolio manager groups') };
      // The format check above already stops names and emails; a failed lookup only skips the "is this a real user" check.
      const ids = [...new Set(['managers', 'finance', 'portfolio', 'appManagers'].flatMap(k => next[k]))];
      const known = ids.length ? await jira.userNames(ids).catch(e => { console.error('userNames', e); return null; }) : {};
      const unknown = known ? ids.filter(id => !known[id]) : [];
      if (unknown.length) throw new UserError('Not Jira users, remove them: ' + unknown.join(', ') + '.');
      await store.set('org:settings', next);
      return { settings: next };
    },
    async saveResources(ctx, { resources, rev }) {
      await need(ctx, 'manageResources', 'Only resource managers can change the resource directory.');
      if (!Array.isArray(resources) || resources.length > 3000) throw new UserError('The directory holds at most 3,000 resources.');
      const list = resources.map(checkResource);
      if (new Set(list.map(r => r.id)).size !== list.length) throw new UserError('Each resource appears once.');
      await alone('org:resources', async () => {
        const stored = (await store.get('org:resources'))?.rev;
        checkRev(rev, stored, 'resource directory');
        await L.set('org:resources', list, { rev: (stored ?? 0) + 1 });
      });
      return directory(ctx);
    },
    searchUsers: async (ctx, { query }) => ({ users: (await jira.users(text(query, 60))).map(u => ({ accountId: u.accountId, name: u.displayName })) }),
    listProjects: async (ctx, { query }) => ({ projects: (await jira.projects(text(query, 60))).map(p => ({ id: String(p.id), key: p.key, name: p.name })) }),

    // ---- booking requests: a project asks for a share of someone's time; a resource manager decides ----
    async requestBooking(ctx, { booking: b }) {
      if (!b || !/^[\w:.-]+$/.test(String(b.resource ?? '')) || !isIso(b.from) || !isIso(b.to) || b.to < b.from || !(b.units > 0 && b.units <= 100)) throw new UserError('A booking needs a resource, dates and units from 1 to 100%.');
      return alone('org:bookings', async () => {
      const list = await L.get('org:bookings');
      const entry = { id: Date.now().toString(36), resource: String(b.resource), project: text(b.project, 40), from: b.from, to: b.to, units: b.units, note: text(b.note, 500), by: ctx.accountId, at: new Date().toISOString(), status: 'requested' };
      // Past 3,000, the oldest finished, rejected or withdrawn bookings make room: requested and approved ones still in effect stay.
      const today = new Date().toISOString().slice(0, 10), next = [...list, entry], over = next.length - 3000;
      const drop = new Set(over > 0 ? next.filter(x => x.to < today || x.status === 'rejected' || x.status === 'cancelled').slice(0, over) : []);
      if (next.length - drop.size > 3000) throw new UserError('3,000 bookings are requested or in effect. A resource manager can reject or cancel some first.');
      await L.set('org:bookings', next.filter(x => !drop.has(x)));
      return { booking: entry };
      });
    },
    /** Resource managers approve, reject or cancel; whoever asked may withdraw (cancel) their own booking. A withdrawn booking stays withdrawn. */
    async decideBooking(ctx, { id, decision }) {
      if (!['approved', 'rejected', 'cancelled'].includes(decision)) throw new UserError('Unknown decision.');
      return alone('org:bookings', async () => {
      const list = await L.get('org:bookings'), b = list.find(x => x.id === id);
      if (!b) throw new UserError('That booking no longer exists.');
      if (b.status === 'cancelled') throw new UserError('That booking was withdrawn.');
      if (!(decision === 'cancelled' && b.by === ctx.accountId)) await need(ctx, 'manageResources', 'Only resource managers approve bookings. You can withdraw your own.');
      const next = list.map(b => (b.id === id ? { ...b, status: decision, decidedBy: ctx.accountId, decidedAt: new Date().toISOString() } : b));
      await L.set('org:bookings', next);
      return { bookings: next };
      });
    },

    // ---- plan templates (outlines without Jira ids) ----
    listTemplates: async () => ({ templates: (await store.get('org:templates')) ?? [] }),
    async getTemplate(ctx, { id }) {
      const t = await store.get('org:template:' + String(id));
      if (!t) throw new UserError('That template was deleted.');
      return { template: t };
    },
    deleteTemplate: (ctx, { id }) => alone('org:templates', async () => {
      const list = (await store.get('org:templates')) ?? [], t = list.find(x => x.id === id);
      if (!t) return { templates: list };
      if (t.by !== ctx.accountId) await need(ctx, 'siteAdmin', 'Only its author or a Jira administrator can delete this template.');
      await store.set('org:templates', list.filter(x => x !== t));
      await store.delete('org:template:' + id);
      return { templates: list.filter(x => x !== t) };
    }),

    // ---- portfolio: hierarchy, objectives, scoring, demand, portfolio scenarios ----
    getPortfolio: async ctx => ({ portfolio: { rev: 0, ...((await store.get('org:portfolio')) ?? { nodes: [], objectives: [], criteria: [], scores: {}, demand: [], scenarios: [] }) }, roles: await roles(ctx) }),
    async savePortfolio(ctx, { portfolio: p }) {
      await need(ctx, 'managePortfolio', 'Only portfolio managers can change the portfolio.');
      const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
      const next = {
        nodes: arr(p?.nodes, 500).map(n => ({ id: text(n.id, 40), name: text(n.name, 120), kind: n.kind === 'program' ? 'program' : 'portfolio', parent: n.parent ? text(n.parent, 40) : null, projects: arr(n.projects, 500).map(x => text(x, 20)), priority: Number.isInteger(n.priority) ? Math.max(0, Math.min(1000, n.priority)) : 500 })),
        objectives: arr(p?.objectives, 200).map(o => ({ id: text(o.id, 40), name: text(o.name, 200), keyResults: arr(o.keyResults, 20).map(k => ({ name: text(k.name, 200), target: Number(k.target) || 0, current: Number(k.current) || 0 })), projects: arr(o.projects, 200).map(x => text(x, 20)) })),
        criteria: arr(p?.criteria, 12).map(c => ({ id: text(c.id, 30), name: text(c.name, 60), weight: Math.max(0, Math.min(100, Number(c.weight) || 0)), higherIsBetter: c.higherIsBetter !== false })),
        scores: Object.fromEntries(Object.entries(p?.scores ?? {}).slice(0, 1000).map(([k, v]) => [text(k, 20), Object.fromEntries(Object.entries(v ?? {}).slice(0, 12).map(([c, x]) => [text(c, 30), Math.max(0, Math.min(10, Number(x) || 0))]))])),
        demand: arr(p?.demand, 200).map(d => ({ id: text(d.id, 40), name: text(d.name, 120), status: ['proposed', 'approved', 'rejected'].includes(d.status) ? d.status : 'proposed', start: isIso(d.start) ? d.start : null, months: Math.max(1, Math.min(60, Number(d.months) || 1)), value: Number(d.value) || 0, cost: Number(d.cost) || 0, risk: Math.max(1, Math.min(5, Number(d.risk) || 3)), roles: arr(d.roles, 20).map(r => ({ role: text(r.role, 60), fte: Math.max(0, Math.min(100, Number(r.fte) || 0)) })) })),
        scenarios: arr(p?.scenarios, 30).map(s => ({ id: text(s.id, 40), name: text(s.name, 80), shifts: Object.fromEntries(Object.entries(s.shifts ?? {}).slice(0, 500).map(([k, v]) => [text(k, 40), Math.max(-104, Math.min(104, Math.round(Number(v) || 0)))])), excluded: arr(s.excluded, 500).map(x => text(x, 40)) }))
      };
      if (bytes(next) > MAX_DOC) throw new UserError('The portfolio is too large to store.');
      return alone('org:portfolio', async () => {
        const stored = (await store.get('org:portfolio'))?.rev;
        checkRev(p?.rev, stored, 'portfolio');
        next.rev = (stored ?? 0) + 1;
        await store.set('org:portfolio', next);
        return { portfolio: next, ...(await syncAvailable(next.nodes)) };
      });
    }
  };

  /** Resolvers that belong to a project page but write site-wide data. */
  const projectApi = needAdmin => ({
    async saveTemplate(ctx, { name, outline }) {
      await needAdmin(ctx);
      name = text(name, 80);
      if (!name || !Array.isArray(outline?.tasks) || !outline.tasks.length) throw new UserError('A template needs a name and tasks.');
      return alone('org:templates', async () => {
      const list = (await store.get('org:templates')) ?? [];
      if (list.length >= 200) throw new UserError('There are already 200 templates. To free one, its author or a Jira administrator deletes it: Import → From a template, choose it, Delete template.');
      const t = { id: Date.now().toString(36), name, by: ctx.accountId, at: new Date().toISOString(), count: outline.tasks.length };
      const body = { ...t, outline: { tasks: outline.tasks.slice(0, 2000), links: (outline.links ?? []).slice(0, 5000) } };
      if (bytes(body) > MAX_DOC) throw new UserError('This plan is too large for a template (about 1,000 tasks fit).');
      await store.set('org:template:' + t.id, body);
      await store.set('org:templates', [...list, t]);
      return { template: t };
      });
    }
  });

  return { api, projectApi, directory, roles, isAppManager, alone, lists: L };
}

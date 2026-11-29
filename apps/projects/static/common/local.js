// Local preview backend: the real service with browser storage and an in-browser fake Jira holding the demo project.
import { createService } from '../../src/service.js';
import { createFakeJira } from '../../src/fake-jira.js';
import { demoJira, demoSettings, demoSettings2, demoOrg, DEMO_PROJECT, DEMO_PROJECTS } from '../../src/demo.js';
import { schedule } from '../../src/scheduler/schedule.js';
import { absenceMap, publishedLoad } from '../../src/scheduler/resources.js';

const PREFIX = 'pmplanner.local.';
const read = k => JSON.parse(localStorage.getItem(PREFIX + k) ?? 'null') ?? undefined;
const write = (k, v) => localStorage.setItem(PREFIX + k, JSON.stringify(v));
const store = {
  get: async k => read(k),
  set: async (k, v) => write(k, v),
  delete: async k => localStorage.removeItem(PREFIX + k),
  claim: async k => (localStorage.getItem(PREFIX + k) ? false : (write(k, 1), true))
};
const fresh = !read('jira');
if (fresh) {
  write('jira', demoJira()); write('p:' + DEMO_PROJECT + ':settings', demoSettings()); write('p:10001:settings', demoSettings2());
  const org = demoOrg();
  write('org:resources', { chunks: 1 }); write('org:resources:0', org.resources); write('org:portfolio', org.portfolio); write('org:settings', org.settings);
  write('org:bookings', { chunks: 1 }); write('org:bookings:0', org.bookings);
}
const jira = createFakeJira(read('jira'), { save: data => write('jira', data) });
const service = createService({ store, jira });
// The issue page names its issue in the URL here; in Jira it comes from Forge's context.
const ctx = { accountId: 'u1', projectId: DEMO_PROJECT, issueId: new URLSearchParams(location.search).get('issue') ?? '10105', canAdmin: async () => true, isSiteAdmin: async () => true };
// The preview only opens ADMS, so SCADA Upgrade publishes its load once here, as if someone had opened it.
const seeded = fresh ? (async () => {
  const scu = { ...ctx, projectId: '10001' }, res = await service.handle('getPlan', scu);
  const runs = publishedLoad(res.plan, schedule(res.plan, { absences: absenceMap(res.resources) }), new Date().toISOString().slice(0, 10));
  await service.handle('publishLoad', scu, { rev: res.rev, key: DEMO_PROJECTS[1].key, runs });
})().catch(e => console.warn('demo load', e)) : Promise.resolve();

export const localCall = async (name, payload) => { await seeded; return service.handle(name, ctx, structuredClone(payload)); };
/** Start over with the demo project. */
export function resetDemo() {
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  location.reload();
}

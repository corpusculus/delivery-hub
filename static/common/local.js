// Local preview backend: the real service with browser storage and an in-browser fake Jira holding the demo project.
import { createService } from '../../src/service.js';
import { createFakeJira } from '../../src/fake-jira.js';
import { demoJira, demoSettings, DEMO_PROJECT } from '../../src/demo.js';

const PREFIX = 'pmplanner.local.';
const read = k => JSON.parse(localStorage.getItem(PREFIX + k) ?? 'null') ?? undefined;
const write = (k, v) => localStorage.setItem(PREFIX + k, JSON.stringify(v));
const store = {
  get: async k => read(k),
  set: async (k, v) => write(k, v),
  delete: async k => localStorage.removeItem(PREFIX + k),
  claim: async k => (localStorage.getItem(PREFIX + k) ? false : (write(k, 1), true))
};
if (!read('jira')) { write('jira', demoJira()); write('p:' + DEMO_PROJECT + ':settings', demoSettings()); }
const jira = createFakeJira(read('jira'), { save: data => write('jira', data) });
const service = createService({ store, jira });
const ctx = { accountId: 'local-preview', projectId: DEMO_PROJECT, canAdmin: async () => true };

export const localCall = (name, payload) => service.handle(name, ctx, structuredClone(payload));
/** Start over with the demo project. */
export function resetDemo() {
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  location.reload();
}

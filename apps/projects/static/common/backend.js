// One call() for both runtimes: Forge bridge inside Jira, the same service in-browser for `npm run dev`.
export async function call(name, payload = {}) {
  const res = import.meta.env.DEV
    ? await (await import('./local.js')).localCall(name, payload)
    : await (await import('@forge/bridge')).invoke(name, payload);
  if (res?.error) throw Object.assign(new Error(res.error), { code: res.code });
  return res;
}

export async function openIssue(key) {
  if (import.meta.env.DEV) return alert('In Jira this opens ' + key + '.');
  (await import('@forge/bridge')).router.open('/browse/' + encodeURIComponent(key));
}

/** Open another page of this app: the portfolio, or a project's plan (moduleKey 'pm-planner' with its key). */
export async function openPage(moduleKey, projectKey) {
  // shortcut: the local preview has one plan page (ADMS), so every project opens that one.
  if (import.meta.env.DEV) return location.assign(moduleKey === 'pm-planner-portfolio' ? '../portfolio/' : '../planner/');
  (await import('@forge/bridge')).router.navigate({ target: 'module', moduleKey, ...(projectKey ? { projectKey } : {}) });
}

export const isLocal = import.meta.env.DEV;

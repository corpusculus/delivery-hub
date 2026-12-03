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
export async function openPage(moduleKey, projectKey, query = {}) {
  const params = new URLSearchParams(query), suffix = params.size ? '?' + params : '';
  if (import.meta.env.DEV) {
    if (projectKey) params.set('project', projectKey);
    const pages = { 'pm-planner-portfolio': 'portfolio', 'pm-planner-settings': 'settings' };
    return location.assign('../' + (pages[moduleKey] ?? 'planner') + '/' + (params.size ? '?' + params : ''));
  }
  return (await import('@forge/bridge')).router.navigate({ target: 'module', moduleKey, ...(projectKey ? { projectKey } : {}), ...(suffix ? { path: '/' + suffix } : {}) });
}

export async function plannerLocation() {
  if (import.meta.env.DEV) return location;
  try { return (await (await import('@forge/bridge')).view.createHistory()).location; }
  catch { return location; }
}

export async function sharePlanRoute(projectKey) {
  if (import.meta.env.DEV || !projectKey) return;
  const url = await (await import('@forge/bridge')).router.getUrl({ target: 'module', moduleKey: 'pm-planner', projectKey });
  if (url?.pathname) await call('sharePlanRoute', { path: url.pathname });
}

export const isLocal = import.meta.env.DEV;

// One call() for both runtimes: Forge bridge inside Jira, the same service in-browser for `npm run dev`.
export const isLocal = import.meta.env.DEV;

export async function call(name, payload = {}) {
  const res = isLocal
    ? await (await import('./local.js')).localCall(name, payload)
    : await (await import('@forge/bridge')).invoke(name, payload);
  if (res?.error) throw Object.assign(new Error(res.error), { code: res.code });
  return res;
}

/** Opens a Delivery Hub Systems page in Jira: '' = systems, '/system/<id>' = a system, 'settings' = the admin page. */
export async function openApp(path) {
  if (isLocal) { location.href = path === 'settings' ? '/static/settings/' : '/static/inventory/#' + path; return; }
  const { view, router } = await import('@forge/bridge');
  // localId: ari:cloud:ecosystem::extension/<app>/<environment>/static/<module>
  const [app, env] = (await view.getContext()).localId.split('/').slice(1, 3);
  router.navigate(path === 'settings' ? `/jira/settings/apps/${app}/${env}` : `/jira/apps/${app}/${env}${path}`);
}

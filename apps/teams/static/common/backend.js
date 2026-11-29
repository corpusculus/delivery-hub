/** The team this page works on; undefined until the backend picks one. */
export const session = { team: undefined };

// One call() for both runtimes: Forge bridge inside Jira, the same service in-browser for `npm run dev`.
export async function call(name, payload = {}) {
  // The caller's local date; the backend accepts it when it is within a day of UTC.
  payload = { team: session.team, ...payload, today: new Date().toLocaleDateString('en-CA') };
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

/** Open a link: an https address (e.g. JFrog) in a new tab, or a Jira path such as /projects/CLD/versions/10012. */
export async function openLink(target) {
  if (!/^(https:\/\/|\/)/.test(target)) return;
  if (import.meta.env.DEV) return target.startsWith('/') ? alert('In Jira this opens ' + target + '.') : void window.open(target, '_blank', 'noopener');
  (await import('@forge/bridge')).router.open(target);
}

export const isLocal = import.meta.env.DEV;

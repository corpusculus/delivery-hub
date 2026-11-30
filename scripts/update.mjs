// Updates the apps already registered and installed from this folder: pulls, installs packages, then per app
// builds, deploys and upgrades the Jira installation (asking Jira for any new permissions).
//   npm run update -- <site>.atlassian.net [--env development|staging|production] [systems projects teams time]
// Defaults: --env production, all four apps. Each manifest.yml must hold your own app id (forge register).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const APPS = ['systems', 'projects', 'teams', 'time'];
const args = process.argv.slice(2), at = args.indexOf('--env');
const env = at < 0 ? 'production' : args[at + 1];
const rest = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1);
const site = String(rest.find(a => a.includes('.')) ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const apps = rest.filter(a => APPS.includes(a));
const stop = msg => { console.error('\n✗ ' + msg); process.exit(1); };
// The site and env reach a shell on Windows, so only plain values are accepted.
if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/i.test(site)) stop('Usage: npm run update -- <site>.atlassian.net [--env production] [systems projects teams time]');
if (!['development', 'staging', 'production'].includes(env)) stop('--env is development, staging or production.');

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (cmd, cmdArgs, cwd = root) => {
  console.log('\n> ' + [cmd, ...cmdArgs].join(' ') + (cwd === root ? '' : '   (in ' + cwd.slice(root.length) + ')'));
  return spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
};

if (!run('forge', ['whoami'])) stop('The Forge CLI is missing or you are not logged in: npm install -g @forge/cli, then forge login.');
// Your app ids are put back after the pull instead of merged: merging a manifest.yml that forge register rewrote can
// break its YAML. The id that differs from the committed one is yours (a broken file may hold both).
const ID = /ari:cloud:ecosystem::app\/[0-9a-f-]+/g, manifests = APPS.map(a => 'apps/' + a + '/manifest.yml');
const committed = m => spawnSync('git', ['show', 'HEAD:' + m], { cwd: root, encoding: 'utf8' }).stdout.match(ID)?.[0];
const ids = manifests.map(m => { const c = committed(m); return readFileSync(root + m, 'utf8').match(ID)?.find(id => id !== c) ?? c; });
if (!run('git', ['checkout', '--', ...manifests])) stop('Could not reset the manifest.yml files (see above).');
const pulled = run('git', ['pull', '--autostash']);
manifests.forEach((m, i) => writeFileSync(root + m, readFileSync(root + m, 'utf8').replace(ID, ids[i])));
if (!pulled) stop('git pull failed: fix it (see above), then run this again. Your app ids are back in the manifest.yml files.');
if (!run('npm', ['install'])) stop('npm install failed (see above).');

const failed = [];
for (const app of apps.length ? apps : APPS) {
  const dir = root + 'apps/' + app;
  console.log('\n\x1b[1m▸ ' + app + ' → ' + env + ' on ' + site + '\x1b[0m');
  // Teams installed with its own `npm run setup` keeps the app id in relay-app-id.txt; that script swaps it in (production only).
  if (app === 'teams' && existsSync(dir + '/relay-app-id.txt')) { if (!run('npm', ['run', 'setup', '--', site], dir)) failed.push(app); continue; }
  const build = 'build' in JSON.parse(readFileSync(dir + '/package.json', 'utf8')).scripts; // dist/ is not in git
  if ((build && !run('npm', ['run', 'build'], dir)) || !run('forge', ['deploy', '-e', env, '--non-interactive'], dir)) { failed.push(app); continue; }
  // Fails harmlessly when nothing needs approving; a real failure is shown above.
  run('forge', ['install', '--upgrade', '-e', env, '--product', 'jira', '--site', site, '--non-interactive'], dir);
}
if (failed.length) stop('Not updated: ' + failed.join(', ') + '. The others are done.');
console.log('\n✓ Updated: ' + (apps.length ? apps : APPS).join(', ') + '.');

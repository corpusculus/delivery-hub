// Installs Delivery Hub Projects on your own Jira Cloud site, or updates it there: npm run setup -- --site acme.atlassian.net
// Options: --env production|staging|development (default production), --import to turn on the TFS / charged-hours web trigger.
// Safe to run again: it only registers, logs in or installs when that has not happened yet.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const arg = name => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1]?.startsWith('--') ? true : process.argv[i + 1] ?? true; };
const win = process.platform === 'win32';
/** Runs a command; `capture` returns its output instead of showing it, `input` is sent to its stdin. */
function run(cmd, args, { capture = false, input } = {}) {
  // Windows starts forge.cmd and npm.cmd only through the shell, which needs arguments with spaces quoted.
  const r = spawnSync(cmd, win ? args.map(a => (/\s/.test(a) ? '"' + a + '"' : a)) : args, { shell: win, encoding: 'utf8', input, stdio: [input == null ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'] });
  return { ok: r.status === 0, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const step = text => console.log('\n\x1b[1m▸ ' + text + '\x1b[0m');
const stop = text => { console.error('\n\x1b[31m✖ ' + text + '\x1b[0m'); process.exit(1); };
const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async q => (process.stdin.isTTY ? (await rl.question(q)).trim() : '');

if (Number(process.versions.node.split('.')[0]) < 22) stop('Node.js 22 or later is needed (you have ' + process.version + '). Get it from https://nodejs.org.');
if (!run('forge', ['--version'], { capture: true }).ok) stop('The Forge CLI is missing. Install it with:  npm install -g @forge/cli   then run this again.');

const env = arg('env') ?? 'production';
if (!['production', 'staging', 'development'].includes(env)) stop('--env is production, staging or development.');
let site = String(arg('site') ?? (await ask('Your Jira site (e.g. acme.atlassian.net): '))).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
if (site && !site.includes('.')) site += '.atlassian.net';
if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site)) stop('Give your Jira site, e.g.  npm run setup -- --site acme.atlassian.net');

step('Packages');
if (!existsSync('node_modules') && !run('npm', ['ci']).ok) stop('npm ci failed.');

step('Atlassian login');
if (!run('forge', ['whoami'], { capture: true }).ok) {
  console.log('Log in with your Atlassian account and an API token (create one at https://id.atlassian.com/manage-profile/security/api-tokens).');
  if (!run('forge', ['login']).ok) stop('Login failed.');
}
console.log(run('forge', ['whoami'], { capture: true }).out.trim().split('\n')[0]);

step('Your copy of the app');
// A fresh clone still carries the id of the author's app; your account registers its own (this rewrites app.id in manifest.yml).
const envs = run('forge', ['environments', 'list', '--non-interactive'], { capture: true });
if (!envs.ok && !/could not be found/i.test(envs.out)) stop('Could not check the app:\n' + envs.out);
if (!envs.ok) {
  console.log('This copy is not registered to your account yet. Registering it as "Delivery Hub Projects" (you will be asked to accept the Forge terms).');
  if (!run('forge', ['register', 'Delivery Hub Projects']).ok) stop('Registering the app failed.');
} else console.log('Registered to your account.');

const wantImport = arg('import') ? true : /^y/i.test(await ask('Turn on the web trigger for TFS work items and charged hours (see ADMIN.md)? [y/N] '));
const secretFile = '.import-secret-' + env + '.txt';
if (wantImport) {
  step('Import token');
  const saved = existsSync(secretFile) ? /token: (\S+)/.exec(readFileSync(secretFile, 'utf8'))?.[1] : null, token = saved ?? randomBytes(32).toString('hex');
  if (!run('forge', ['variables', 'set', '--encrypt', '--read-secret-value', '-e', env, '--non-interactive', 'PM_IMPORT_TOKEN'], { capture: true, input: token }).ok) stop('Could not store the import token.');
  writeFileSync(secretFile, 'token: ' + token + '\n'); chmodSync(secretFile, 0o600);
  console.log((saved ? 'Kept' : 'Created') + ' the token in ' + secretFile + ' (keep it secret; git ignores it).');
}

step('Build and deploy to ' + env);
if (!run('npm', ['run', 'build']).ok) stop('The build failed.');
let deploy = run('forge', ['deploy', '-e', env, '--non-interactive'], { capture: true });
const rule = /--approve (\S+)/.exec(deploy.out)?.[1];
if (!deploy.ok && rule) {
  console.log(deploy.out.trim());
  if (!/^y/i.test(await ask('Atlassian asks to approve this as a major version (sites then confirm the upgrade). Approve? [y/N] '))) stop('Deploy not approved.');
  deploy = run('forge', ['deploy', '-e', env, '--non-interactive', '--approve', rule], { capture: true });
}
console.log(deploy.out.trim().split('\n').filter(l => /✔|Deployed|rror/.test(l)).join('\n'));
if (!deploy.ok) stop('Deploy failed:\n' + deploy.out);

step('Install on ' + site);
const installed = run('forge', ['install', 'list', '--non-interactive'], { capture: true }).out.split('\n').some(l => l.includes(site) && l.toLowerCase().includes(env));
const install = installed
  ? run('forge', ['install', '--upgrade', '--site', site, '--product', 'jira', '-e', env, '--non-interactive', '--confirm-scopes'])
  : run('forge', ['install', '--site', site, '--product', 'jira', '-e', env]); // asks you to confirm the permissions
if (!install.ok) stop('Install failed. You must be a site admin of ' + site + '.');

if (wantImport) {
  step('Import web trigger');
  const out = run('forge', ['webtrigger', 'create', '-f', 'pm-planner-import', '-s', site, '-p', 'Jira', '-e', env, '--non-interactive'], { capture: true }).out;
  const url = /https:\/\/\S*webtrigger\S*/.exec(out)?.[0];
  if (!url) stop('Could not create the web trigger URL:\n' + out);
  writeFileSync(secretFile, readFileSync(secretFile, 'utf8').replace(/url: .*\n/, '') + 'url: ' + url + '\n');
  console.log('URL and token are in ' + secretFile + '. Use them with tools/planner-import.ps1 -HookUrl <url> -Token <token>.');
}

rl.close();
console.log(`
\x1b[32m✔ Delivery Hub Projects is on ${site} (${env}).\x1b[0m
Next:
  • Open a Jira project → "Project plan" in the project's tabs (under "Apps" or "More" if hidden).
  • Project settings → Apps → Delivery Hub Projects: start date, working days, holidays.
  • Apps → "Delivery Hub Projects" → Directory & access: choose resource managers, finance viewers and portfolio managers.
  • Read ADMIN.md for the Jira screens and permissions the planner needs.
To update later: git pull, then run  npm run setup -- --site ${site}${env === 'production' ? '' : ' --env ' + env}  again.`);

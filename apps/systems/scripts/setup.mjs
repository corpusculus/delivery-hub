// One command for a Jira admin: installs or updates Delivery Hub Systems on their own Jira site, as their own Forge app (so their
// account pays its usage, not the maintainer's). Run `npm run setup`; add `-- --dry-run` to print the steps only.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const UPSTREAM_ID = 'ari:cloud:ecosystem::app/998fbd47-1a1e-4def-8bf6-02546d1e8cd3'; // the maintainer's app: never deploy to it
const STATE = join(homedir(), '.census-forge.json'); // this computer's app ID and site, so updates reuse the same app
const DRY = process.argv.includes('--dry-run');
const WIN = process.platform === 'win32';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const step = t => console.log('\n\x1b[1m' + t + '\x1b[0m');
const stop = msg => { console.error('\n✗ ' + msg); process.exit(1); };
const run = (cmd, args, { capture = false, changes = true } = {}) => {
  if (DRY && changes) { console.log('  (dry run) ' + [cmd, ...args].join(' ')); return { status: 0, stdout: '' }; }
  return spawnSync(cmd, args, { stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit', shell: WIN, encoding: 'utf8' });
};
const hasForge = spawnSync('forge', ['--version'], { stdio: 'ignore', shell: WIN }).status === 0;
const forge = (args, o) => (hasForge ? run('forge', args, o) : run('npx', ['--yes', '@forge/cli@latest', ...args], o));

function ask(question, hidden = false) {
  if (process.stdin.readableEnded) return Promise.resolve('');
  return new Promise(done => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    if (hidden) rl._writeToOutput = s => { if (s.includes(question)) process.stdout.write(s); };
    rl.on('close', () => done('')); // input ended (piped stdin): answer empty instead of hanging
    rl.question(question, answer => { done(answer.trim()); rl.close(); if (hidden) process.stdout.write('\n'); });
  });
}

const ID = /ari:cloud:ecosystem::app\/[0-9a-f-]+/;
const manifestId = () => readFileSync('manifest.yml', 'utf8').match(ID)?.[0];
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const save = () => DRY || writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n');

step('1/6 Checking Node.js');
if (+process.versions.node.split('.')[0] < 22) stop('Delivery Hub Systems needs Node.js 22 or newer (this is ' + process.version + '). Install the LTS version from https://nodejs.org, then run this again.');
console.log('  Node.js ' + process.version);

step('2/6 Getting the latest Delivery Hub Systems');
if (!state.appId && manifestId() !== UPSTREAM_ID) { state.appId = manifestId(); save(); } // registered by hand before
// The app ID in manifest.yml is ours (step 4 writes it back), so drop it before pulling: merging it can leave conflict markers.
if (run('git', ['rev-parse', '--is-inside-work-tree'], { capture: true, changes: false }).status !== 0) console.log('  Not a git checkout: using the files in this folder.');
else if (run('git', ['checkout', '--', 'manifest.yml']).status || run('git', ['pull', '--ff-only']).status) console.log('  Could not update from git: continuing with the code in this folder.');

step('3/6 Signing in to Atlassian');
if (forge(['whoami'], { changes: false }).status) {
  console.log('  Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens\n  (if it asks for an app, choose Forge). It is used only while this runs and is not saved.');
  process.env.FORGE_EMAIL = await ask('  Atlassian account email: ');
  process.env.FORGE_API_TOKEN = await ask('  API token (hidden): ', true);
  if (!process.env.FORGE_EMAIL || !process.env.FORGE_API_TOKEN || forge(['whoami'], { changes: false }).status) stop('Sign-in failed: check the email and the token.');
}

step('4/6 Your own Delivery Hub Systems app');
if (!state.appId) {
  console.log('  Creating a Delivery Hub Systems app under your account. Forge asks for a developer space: pick your company\'s if there is one.');
  if (forge(['register', 'Delivery Hub Systems']).status) stop('forge register failed: see the messages above.');
  state.appId = DRY ? '<new app ID>' : manifestId(); save();
} else if (!DRY) writeFileSync('manifest.yml', readFileSync('manifest.yml', 'utf8').replace(ID, state.appId));
console.log('  App ID: ' + state.appId + '  (remembered in ' + STATE + ')');

step('5/6 Building and uploading Delivery Hub Systems');
if (run('npm', ['install']).status || run('npm', ['run', 'build']).status) stop('The build failed: see the messages above.');
if (forge(['deploy', '-e', 'production']).status) stop('forge deploy failed: see the messages above.');

step('6/6 Installing on your Jira site');
const typed = await ask('  Jira site' + (state.site ? ' [' + state.site + ']' : ' (example: yourcompany.atlassian.net)') + ': ');
const site = (typed || state.site || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
if (!/^[a-z0-9-]+\.(atlassian\.net|jira\.com)$/.test(site)) stop('"' + site + '" is not a Jira Cloud site address.');
state.site = site; save();
let current = null;
try { current = JSON.parse(forge(['install', 'list', '--json', '-e', 'production'], { capture: true, changes: false }).stdout).find(i => i.site === site && /jira/i.test(i.product)); } catch { /* not installed yet */ }
if (current?.status === 'Up-to-date') console.log('  Already installed and up to date.');
else if (forge(['install', '-e', 'production', '-s', site, '-p', 'Jira', ...(current ? ['--upgrade'] : [])]).status) stop('forge install failed. You need to be a Jira admin on ' + site + '.');

console.log('\n✓ Delivery Hub Systems is ready on ' + site + '.\n  Next: in Jira open Settings → Apps → Delivery Hub Systems settings.\n  To update later, run npm run setup again.');

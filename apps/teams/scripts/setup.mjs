// Installs or updates Delivery Hub Teams on a Jira site under your own Atlassian account:
//   npm run setup -- yoursite.atlassian.net
// Your app id is kept in relay-app-id.txt (not in manifest.yml), so the same command
// works again after a failed step or after downloading a newer version.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const AUTHOR_ID = 'd480a29e-d346-449b-b4d8-8019c22c5279';
const ID_FILE = 'relay-app-id.txt';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const site = (process.argv[2] || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
// The site goes into a shell command, so only a plain Jira Cloud host name is accepted.
if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/i.test(site)) {
  console.error('Usage: npm run setup -- yoursite.atlassian.net');
  process.exit(1);
}

const forge = 'npx -y @forge/cli@latest';
const run = (cmd, mayFail = false) => {
  console.log(`\n> ${cmd}`);
  const ok = spawnSync(cmd, { stdio: 'inherit', shell: true }).status === 0;
  if (!ok && !mayFail) throw new Error(cmd);
  return ok;
};
const manifest = readFileSync('manifest.yml', 'utf8');
const useId = id => writeFileSync('manifest.yml', manifest.replace(ID, id));

try {
  run('npm install');
  if (!run(`${forge} whoami`, true)) run(`${forge} login`);
  if (existsSync(ID_FILE)) {
    useId(readFileSync(ID_FILE, 'utf8').trim().match(ID)[0]);
  } else {
    run(`${forge} register "Delivery Hub Teams"`);
    const id = readFileSync('manifest.yml', 'utf8').match(ID)[0];
    if (id === AUTHOR_ID) throw new Error('forge register (the app id did not change)');
    writeFileSync(ID_FILE, id + '\n');
  }
  run('npm run build');
  run(`${forge} deploy -e production`);
  const install = `${forge} install -e production --product jira --site ${site}`;
  if (!run(install, true)) run(`${install} --upgrade`);
  console.log(`
Done. Delivery Hub Teams is installed on ${site}.
Set it up in Jira settings → Apps → Delivery Hub Teams settings (ADMIN.md, "First-time setup").
Keep ${ID_FILE}: it holds your app id. To update later, put it in the new version's folder and run the same command.`);
} catch (e) {
  console.error(`\nStopped at: ${e.message}\nFix the problem shown above, then run  npm run setup -- ${site}  again.`);
  process.exitCode = 1;
} finally {
  writeFileSync('manifest.yml', manifest); // leave manifest.yml unchanged, so updating the folder never conflicts
}

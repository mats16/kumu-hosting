import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const temp = mkdtempSync(join(tmpdir(), 'kumu-hosting-smoke-'));
const listener = createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const secret = randomBytes(32).toString('hex');
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
config.main = resolve(config.main);
config.assets.directory = resolve(config.assets.directory);
config.d1_databases[0].migrations_dir = resolve('migrations');
config.vars = { ...config.vars, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret, ALLOW_EMAIL_SIGNUP: 'true' };
const configPath = join(temp, 'wrangler.json');
writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
const wrangler = resolve('node_modules/wrangler/bin/wrangler.js');
const common = ['--config', configPath, '--persist-to', join(temp, 'state')];
let child, logs = '';
try {
  await exec(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'kumu-hosting', '--local', ...common], { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, maxBuffer: 2 * 1024 * 1024 });
  child = spawn(process.execPath, [wrangler, 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--log-level', 'error', ...common], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(500) })).ok; } catch {}
    if (ready) break;
    if (child.exitCode !== null) throw new Error('wrangler dev exited');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert(ready, 'local Worker did not start');
  const signup = await fetch(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'smoke@example.com', password: 'local-smoke-only-password', name: 'Smoke' }) });
  assert.equal(signup.status, 200, await signup.clone().text());
  const cookie = signup.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const prepared = await fetch(`${origin}/api/deployments/prepare`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'smoke', visibility: 'unlisted' }) });
  assert.equal(prepared.status, 201, await prepared.clone().text());
  const deployment = await prepared.json();
  const info = await (await fetch(`${origin}/api/info`)).json();
  const cliEnv = { ...process.env, KUMU_DEPLOY_TOKEN: deployment.token, npm_config_cache: join(temp, 'npm'), npm_config_update_notifier: 'false' };
  const args = ['--yes', info.cliUrl, 'push', resolve('examples/hello/deck.json'), '--url', deployment.deployUrl];
  const dry = await exec('npx', [...args, '--dry-run'], { env: cliEnv, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  const pushed = await exec('npx', args, { env: cliEnv, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  const result = JSON.parse(pushed.stdout);
  assert.equal(result.deployed, true); assert.equal(result.pageCount, 2);
  const html = await fetch(result.url); assert.equal(html.status, 200);
  const body = await html.text();
  const script = /<script type="module" src="([^"]+)"/.exec(body)?.[1];
  assert(script?.includes(info.serverKumuCommit));
  assert.equal((await fetch(`${origin}${script}`)).status, 200);
  const sceneUrl = `${origin}/r/${result.deckId}/${result.buildHash}/scene.json`;
  const scene = await (await fetch(sceneUrl)).json();
  assert.equal(scene.format, 'kumu-scene/1'); assert.equal(scene.pages.length, 2);
  const cached = await fetch(sceneUrl); assert.equal(cached.headers.get('x-kumu-cache'), 'HIT');
  console.log('PASS: local D1 migrations → login → prepare → npx URL CLI dry-run → deploy → Viewer assets → SceneDeck → Cache API');
} catch (error) {
  console.error(logs.replaceAll(secret, '[redacted]'));
  throw error;
} finally {
  if (child && child.exitCode === null) {
    const closed = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const forced = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed; clearTimeout(forced);
  }
  rmSync(temp, { recursive: true, force: true });
}

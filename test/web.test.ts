import { expect, it } from 'vitest';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compileBundle } from '../src/kumu/compile';
import { bundleInput } from '../src/shared/protocol';

const chrome = process.env.KUMU_CHROME ?? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const browserTest = it.skipIf(!chrome);
const bundle = async (entry: string) => (await build({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'esm', write: false })).outputFiles[0].text;
async function inBrowser(handler: RequestListener): Promise<string> {
  const server = createServer(handler), temp = mkdtempSync(join(tmpdir(), 'kumu-web-'));
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('ローカルポートを取得できません');
    const { stdout } = await promisify(execFile)(chrome!, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${join(temp, 'profile')}`, '--window-size=1000,700', '--virtual-time-budget=3000', '--dump-dom', `http://127.0.0.1:${address.port}/`], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(temp, { recursive: true, force: true });
  }
}

browserTest('実際の Viewer が画面の高さを取り、ページの枠が潰れない', async () => {
  const js = await bundle('src/web/viewer-entry.ts'), css = readFileSync('src/web/style.css', 'utf8');
  const compiled = await compileBundle(bundleInput.parse({ entry: 'deck.json', files: {
    'deck.json': JSON.stringify({ apiVersion: 'slides/v1', kind: 'deck', name: 'Browser test', theme_name: 'white', pages: ['page.json'] }),
    'page.json': JSON.stringify({ apiVersion: 'slides/v1', kind: 'page', type: 'cover', kicker: 'KUMU', title: 'Hello' }),
  } }));
  expect(compiled.scene, JSON.stringify(compiled.diagnostics)).toBeTruthy();
  const output = await inBrowser((req, res) => {
    if (req.url === '/viewer.js') { res.setHeader('content-type', 'text/javascript'); res.end(js); }
    else if (req.url === '/scene.json') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(compiled.scene)); }
    else {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><style>${css}</style><main id="viewer" data-scene="/scene.json"></main><script>const originalFetch=fetch;window.fetch=(input,init)=>String(input).startsWith('https:')?Promise.resolve(new Response('',{status:404})):originalFetch(input,init)</script><script type="module" src="/viewer.js"></script><script>setTimeout(()=>{const root=document.querySelector('#viewer'),frame=root.firstElementChild?.firstElementChild,result=document.createElement('pre');result.id='browser-result';result.textContent=root.getBoundingClientRect().height>=innerHeight-1&&frame?.getBoundingClientRect().height>100?'pass':'collapsed';document.body.append(result)},1000)</script>`);
    }
  });
  expect(output).toContain('<pre id="browser-result">pass</pre>');
}, 35_000);

browserTest('新規登録の UI が OAuth の継続 URL を /app で上書きしない', async () => {
  const js = await bundle('src/web/app.ts');
  let signupCalled = false;
  const output = await inBrowser((req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(js); }
    else if (req.url === '/api/auth/sign-up/email') {
      signupCalled = true; res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: 'local-test-token', user: { id: 'local-test-user' }, redirect: true, url: '#consent' }));
    }
    else if (req.url === '/app') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end('<pre id="browser-result">wrong redirect</pre>'); }
    else {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><main id="app" data-screen="login" data-signup="true"></main><pre id="browser-result">waiting</pre><script type="module" src="/app.js"></script><script>addEventListener('hashchange',()=>{document.querySelector('#browser-result').textContent=location.hash==='#consent'?'pass':'wrong redirect'});addEventListener('DOMContentLoaded',()=>{document.querySelector('input[type=email]').value='browser@example.com';document.querySelector('input[type=password]').value='browser-password';[...document.querySelectorAll('button')].find(b=>b.textContent.includes('アカウントを作成')).click()})</script>`);
    }
  });
  expect(signupCalled, output).toBe(true);
  expect(output).toContain('<pre id="browser-result">pass</pre>');
}, 35_000);

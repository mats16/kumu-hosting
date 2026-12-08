import { beforeAll, beforeEach, describe, expect, it, inject } from 'vitest';
import { env, applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import type { AppBindings } from '../src/env';
import { prepareDeploy } from '../src/db/decks';
import { sha256 } from '../src/kumu/hash';
import assets from '../src/generated/assets.json';

const bindings = env as AppBindings;
const origin = 'http://localhost:8787';
let cookie: string, userId: string, apiKey: string;
const cover = (title = 'はじめのスライド') => ({ apiVersion: 'slides/v1', kind: 'deck', name: title, theme_name: 'white', pages: ['page.json'] });
const bundle = (title = 'はじめのスライド') => ({ entry: 'deck.json', files: { 'deck.json': JSON.stringify(cover(title)), 'page.json': JSON.stringify({ apiVersion: 'slides/v1', kind: 'page', type: 'cover', kicker: 'KUMU', title }) }, cliKumuCommit: assets.kumuCommit });

async function call(path: string, options: RequestInit = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${origin}${path}`, options), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const authenticated = (method = 'GET', body?: unknown): RequestInit => ({ method, headers: { cookie, origin, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const push = (id: string, token: string, value: unknown) => call(`/api/decks/${id}/deploy`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(value) });
async function prepare(input: Record<string, unknown> = {}) {
  const response = await call('/api/deployments/prepare', authenticated('POST', input));
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json() as Promise<{ deckId: string; token: string; expectedRevId: string | null; command: string }>;
}

beforeAll(async () => {
  await applyD1Migrations(bindings.DB, inject('migrations'));
  const response = await call('/api/auth/sign-up/email', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'local-test-password', name: 'Owner' }) });
  expect(response.status, await response.clone().text()).toBe(200);
  const data = await response.json() as { user: { id: string } };
  userId = data.user.id;
  cookie = response.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  expect(cookie).toContain('session_token');
  const key = await call('/api/keys', authenticated('POST', { name: 'test' }));
  expect(key.status, await key.clone().text()).toBe(201);
  apiKey = ((await key.json()) as { key: string }).key;
});

describe('認証と MCP', () => {
  it('API Key と OAuth の発見情報を提供し、Cookie だけの MCP を拒否する', async () => {
    const denied = await call('/mcp', authenticated('POST', {}));
    expect(denied.status).toBe(401); expect(denied.headers.get('www-authenticate')).toContain('oauth-protected-resource/mcp');
    const resource = await (await call('/.well-known/oauth-protected-resource/mcp')).json() as { authorization_servers: string[] };
    expect(resource.authorization_servers).toEqual([`${origin}/api/auth`]);
    const server = await (await call('/.well-known/oauth-authorization-server/api/auth')).json() as Record<string, unknown>;
    expect(server.issuer).toBe(`${origin}/api/auth`); expect(server.registration_endpoint).toBeTruthy();
    const result = await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(result.status, await result.clone().text()).toBe(200);
    const response = await result.json() as { result: { tools: { name: string }[] } };
    expect(response.result.tools.map(t => t.name).sort()).toEqual(['kumu_delete_deck', 'kumu_get_deck', 'kumu_list_decks', 'kumu_prepare_deploy', 'kumu_update_deck']);
  });
  it('Cookie の変更操作で Origin と所有権を確認する', async () => {
    expect((await call('/api/deployments/prepare', { ...authenticated('POST', {}), headers: { cookie, 'content-type': 'application/json', origin: 'https://attacker.example' } })).status).toBe(403);
    expect((await call('/api/decks/' + crypto.randomUUID(), authenticated())).status).toBe(404);
    expect((await call('/api/keys', { headers: { authorization: `Bearer ${apiKey}` } })).status).toBe(403);
  });
  it('API Key の名前は各作成経路で 100 文字まで受け付ける', async () => {
    for (const path of ['/api/keys', '/api/auth/api-key/create']) {
      const response = await call(path, authenticated('POST', { name: 'k'.repeat(100) }));
      expect(response.status, await response.clone().text()).toBe(path === '/api/keys' ? 201 : 200);
      const key = await response.json() as { id: string; name: string };
      expect(key.name).toHaveLength(100);
      const updated = await call('/api/auth/api-key/update', authenticated('POST', { keyId: key.id, name: 'n'.repeat(100) }));
      expect(updated.status, await updated.clone().text()).toBe(200);
      expect((await call(path, authenticated('POST', { name: 'k'.repeat(101) }))).status).toBe(400);
    }
  });
  it('標準の API Key 作成・更新経路でも 30 日の期限を保つ', async () => {
    const start = Date.now();
    const created = await call('/api/auth/api-key/create', authenticated('POST', { name: 'expiration policy', expiresIn: null }));
    expect(created.status, await created.clone().text()).toBe(200);
    const key = await created.json() as { id: string; expiresAt: string };
    const expiry = Date.parse(key.expiresAt);
    expect(expiry).toBeGreaterThanOrEqual(start + 30 * 86400_000 - 1000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 30 * 86400_000);
    expect((await call('/api/auth/api-key/update', authenticated('POST', { keyId: key.id, expiresIn: null }))).status).toBe(400);
    expect((await call('/api/auth/api-key/create', authenticated('POST', { name: 'custom expiry', expiresIn: 31 * 86400 }))).status).toBe(400);
    const stored = await bindings.DB.prepare('SELECT expiresAt FROM apikey WHERE id = ?').bind(key.id).first<{ expiresAt: number }>();
    expect(stored?.expiresAt).toBe(expiry);
  });
  it('独自 prefix の API Key も管理 API・MCP・直接デプロイで使える', async () => {
    const created = await call('/api/auth/api-key/create', authenticated('POST', { name: 'custom prefix', prefix: 'agent_' }));
    expect(created.status, await created.clone().text()).toBe(200);
    const key = await created.json() as { id: string; key: string };
    expect(key.key).toMatch(/^agent_/);
    const me = await call('/api/me', { headers: { authorization: `Bearer ${key.key}` } });
    expect(me.status).toBe(200); expect(await me.json()).toMatchObject({ userId });
    const mcp = await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(mcp.status).toBe(200);
    const p = await prepare();
    const initial = await push(p.deckId, p.token, bundle()); expect(initial.status).toBe(201);
    const current = await initial.json() as { activeRevId: string };
    expect((await push(p.deckId, key.key, { ...bundle('custom prefix update'), expectedRevId: current.activeRevId })).status).toBe(201);
    expect((await call('/api/auth/api-key/create', authenticated('POST', { name: 'invalid prefix', prefix: 'agent.' }))).status).toBe(400);
    expect((await call(`/api/keys/${key.id}`, authenticated('DELETE'))).status).toBe(200);
    expect((await call('/api/me', { headers: { authorization: `Bearer ${key.key}` } })).status).toBe(401);
    expect((await call('/api/me', { headers: { authorization: 'Bearer invalid.jwt.token' } })).status).toBe(401);
  });
  it('OAuth の DCR・PKCE・同意・JWT から MCP を呼び出す', async () => {
    const registered = await call('/api/auth/oauth2/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Local MCP test', redirect_uris: ['http://127.0.0.1:9876/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'decks:write offline_access' }) });
    expect(registered.status, await registered.clone().text()).toBe(201);
    const client = await registered.json() as { client_id: string };
    const verifier = 'a'.repeat(64);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:9876/callback', response_type: 'code', scope: 'decks:write offline_access', resource: `${origin}/mcp`, code_challenge: challenge, code_challenge_method: 'S256', state: 'test-state' });
    const authorization = await call(`/api/auth/oauth2/authorize?${query}`, { headers: { cookie }, redirect: 'manual' });
    expect(authorization.status, await authorization.clone().text()).toBe(302);
    const consentUrl = new URL(authorization.headers.get('location')!, origin);
    expect(consentUrl.pathname, consentUrl.toString()).toBe('/consent');
    const consentScreen = await call(`/consent${consentUrl.search}`, { headers: { cookie } });
    expect(consentScreen.status).toBe(200);
    const clientInfo = await call(`/api/auth/oauth2/public-client?client_id=${client.client_id}`, { headers: { cookie } });
    expect(clientInfo.status).toBe(200);
    expect((await clientInfo.json() as { client_name: string }).client_name).toBe('Local MCP test');
    const approved = await call('/api/auth/oauth2/consent', authenticated('POST', { accept: true, oauth_query: consentUrl.search.slice(1) }));
    expect(approved.status, await approved.clone().text()).toBe(200);
    const approvedData = await approved.json() as { url: string };
    const code = new URL(approvedData.url).searchParams.get('code')!;
    const form = new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'http://127.0.0.1:9876/callback', code, code_verifier: verifier, resource: `${origin}/mcp` });
    const exchanged = await call('/api/auth/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    expect(exchanged.status, await exchanged.clone().text()).toBe(200);
    const tokens = await exchanged.json() as { access_token: string; refresh_token: string };
    expect(tokens.refresh_token).toBeTruthy();
    const result = await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'kumu_list_decks', arguments: {} } }) });
    expect(result.status, await result.clone().text()).toBe(200);
    const rpc = await result.json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(rpc.result.isError).not.toBe(true); expect(JSON.parse(rpc.result.content[0].text).decks).toBeInstanceOf(Array);
    const refresh = await call('/api/auth/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, resource: `${origin}/mcp` }).toString() });
    expect(refresh.status, await refresh.clone().text()).toBe(200);
  });
});

describe('デプロイ・競合・公開範囲', () => {
  beforeEach(async () => {
    await bindings.DB.prepare('DELETE FROM request_limits').run();
  });

  it('無効・期限切れトークンを本文の読み取り前に拒否する', async () => {
    const p = await prepare();
    await bindings.DB.prepare('UPDATE deploy_tokens SET expires_at = 0 WHERE token_hash = ?').bind(await sha256(p.token)).run();
    for (const token of ['invalid-token', p.token]) {
      const request = new Request(`${origin}/api/decks/${p.deckId}/deploy`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: 'invalid JSON' });
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, bindings, ctx);
      await waitOnExecutionContext(ctx);
      expect(response.status).toBe(401);
      expect(request.bodyUsed).toBe(false);
    }
  });

  it('下書きを作らず、dryRun とコンパイル失敗でトークンを消費しない', async () => {
    const p = await prepare({ slug: 'dryrun-test' });
    expect(await bindings.DB.prepare('SELECT id FROM decks WHERE id = ?').bind(p.deckId).first()).toBeNull();
    expect((await call('/s/dryrun-test')).status).toBe(404);
    expect(p.command).toContain('KUMU_DEPLOY_TOKEN='); expect(p.command).not.toContain('--token');
    const failed = await push(p.deckId, p.token, { ...bundle(), files: { 'deck.json': '{}' } });
    expect(failed.status).toBe(422);
    const dry = await push(p.deckId, p.token, { ...bundle(), dryRun: true });
    expect(dry.status, await dry.clone().text()).toBe(200);
    expect((await bindings.BUCKET.list({ prefix: `src/${p.deckId}/` })).objects).toHaveLength(0);
    const stored = await bindings.DB.prepare('SELECT used_at FROM deploy_tokens WHERE token_hash = ?').bind(await sha256(p.token)).first();
    expect(stored?.used_at).toBeNull();
    const saved = await push(p.deckId, p.token, bundle());
    expect(saved.status, await saved.clone().text()).toBe(201);
    expect(await bindings.BUCKET.head(`viewer${assets.viewer}`)).not.toBeNull();
    expect((await push(p.deckId, p.token, bundle())).status).toBe(401);
  });

  it('同時デプロイの片方だけが成功し、孤立リビジョンを作らない', async () => {
    const p = await prepare({ slug: 'cas-test' }); expect((await push(p.deckId, p.token, bundle())).status).toBe(201);
    const [a, b] = await Promise.all([prepareDeploy(bindings, userId, { deckId: p.deckId }), prepareDeploy(bindings, userId, { deckId: p.deckId })]);
    const results = await Promise.all([push(p.deckId, a.token, bundle('first')), push(p.deckId, b.token, bundle('second'))]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const count = await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deck_revisions WHERE deck_id = ?').bind(p.deckId).first<{ n: number }>();
    expect(count?.n).toBe(2);
  });

  it('同じ新規トークンの同時実行を 1 回に限定する', async () => {
    const p = await prepare({ slug: 'replay-test' });
    const responses = await Promise.all([push(p.deckId, p.token, bundle('a')), push(p.deckId, p.token, bundle('b'))]);
    expect(responses.filter(r => r.status === 201)).toHaveLength(1);
    expect(responses.every(r => [201, 401, 409].includes(r.status))).toBe(true);
    const count = await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deck_revisions WHERE deck_id = ?').bind(p.deckId).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('同一内容は容量とリビジョンを増やさず、トークンを 1 回だけ消費する', async () => {
    const p = await prepare();
    const first = await push(p.deckId, p.token, bundle());
    expect(first.status).toBe(201);
    const deck = await first.json() as { activeRevId: string };
    const before = await bindings.DB.prepare('SELECT used_bytes FROM storage_accounts WHERE owner_id = ?').bind(userId).first();
    const update = await prepare({ deckId: p.deckId });
    await bindings.DB.prepare('UPDATE storage_accounts SET max_bytes = used_bytes WHERE owner_id = ?').bind(userId).run();
    const responses = await Promise.all([push(p.deckId, update.token, bundle()), push(p.deckId, update.token, bundle())]);
    expect(responses.filter(r => r.status === 200)).toHaveLength(1);
    expect(responses.every(r => [200, 401, 409].includes(r.status))).toBe(true);
    expect(await responses.find(r => r.status === 200)!.json()).toMatchObject({ deployed: false, unchanged: true, activeRevId: deck.activeRevId });
    expect((await push(p.deckId, update.token, bundle())).status).toBe(401);
    expect(await bindings.DB.prepare('SELECT used_bytes FROM storage_accounts WHERE owner_id = ?').bind(userId).first()).toEqual(before);
    expect((await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deck_revisions WHERE deck_id = ?').bind(p.deckId).first())?.n).toBe(1);
  });

  it('直近 10 リビジョンに制限し、容量超過の失敗時は履歴削除も巻き戻す', async () => {
    const p = await prepare();
    const first = await push(p.deckId, p.token, bundle('revision-00'));
    expect(first.status).toBe(201);
    let revision = (await first.json() as { activeRevId: string }).activeRevId;
    const firstRevision = revision;
    for (let i = 1; i < 10; i++) {
      const response = await push(p.deckId, apiKey, { ...bundle(`revision-${String(i).padStart(2, '0')}`), expectedRevId: revision });
      expect(response.status, await response.clone().text()).toBe(201);
      revision = (await response.json() as { activeRevId: string }).activeRevId;
    }
    await bindings.DB.prepare('UPDATE storage_accounts SET max_bytes = used_bytes WHERE owner_id = ?').bind(userId).run();
    const next = await push(p.deckId, apiKey, { ...bundle('revision-10'), expectedRevId: revision });
    expect(next.status, await next.clone().text()).toBe(201);
    const rows = () => bindings.DB.prepare('SELECT id FROM deck_revisions WHERE deck_id = ? ORDER BY id').bind(p.deckId).all();
    const retained = await rows();
    expect(retained.results).toHaveLength(10);
    expect(retained.results.map(row => row.id)).not.toContain(firstRevision);
    const total = await bindings.DB.prepare('SELECT SUM(storage_bytes) AS bytes FROM deck_revisions WHERE owner_id = ?').bind(userId).first();
    expect((await bindings.DB.prepare('SELECT used_bytes FROM storage_accounts WHERE owner_id = ?').bind(userId).first())?.used_bytes).toBe(total?.bytes);

    const update = await prepare({ deckId: p.deckId });
    await bindings.DB.prepare('UPDATE storage_accounts SET max_bytes = used_bytes WHERE owner_id = ?').bind(userId).run();
    const failed = await push(p.deckId, update.token, bundle('large'.repeat(1000)));
    expect(failed.status, await failed.clone().text()).toBe(413);
    expect((await rows()).results).toEqual(retained.results);
    expect((await bindings.DB.prepare('SELECT used_at FROM deploy_tokens WHERE token_hash = ?').bind(await sha256(update.token)).first())?.used_at).toBeNull();
    expect((await bindings.DB.prepare('SELECT used_bytes FROM storage_accounts WHERE owner_id = ?').bind(userId).first())?.used_bytes).toBe(total?.bytes);
  });

  it('slug 競合時は新規行・リビジョン・トークン消費をすべてロールバックする', async () => {
    const a = await prepare({ slug: 'same-slug' }), b = await prepare({ slug: 'same-slug' });
    expect((await push(a.deckId, a.token, bundle())).status).toBe(201);
    expect((await push(b.deckId, b.token, bundle())).status).toBe(409);
    expect(await bindings.DB.prepare('SELECT id FROM decks WHERE id = ?').bind(b.deckId).first()).toBeNull();
    expect((await bindings.DB.prepare('SELECT used_at FROM deploy_tokens WHERE token_hash = ?').bind(await sha256(b.token)).first())?.used_at).toBeNull();
  });

  it('private・unlisted・public と、キャッシュ後の非公開化・削除を認可する', async () => {
    const p = await prepare({ slug: 'access-test' });
    const result = await push(p.deckId, p.token, bundle('<script>alert(1)</script>'));
    expect(result.status).toBe(201);
    const data = await result.json() as { buildHash: string };
    const sceneUrl = `/r/${p.deckId}/${data.buildHash}/scene.json`;
    expect((await call('/s/access-test')).status).toBe(404);
    expect((await call(sceneUrl)).status).toBe(404);
    const owner = await call('/s/access-test', authenticated());
    expect(owner.status).toBe(200);
    const ownerHtml = await owner.text();
    expect(ownerHtml).toContain('&lt;script&gt;'); expect(ownerHtml).toContain('noindex,nofollow');
    expect(await (await call('/login')).text()).toContain('noindex,nofollow');
    const privateScene = await call(sceneUrl, authenticated());
    expect(privateScene.headers.get('x-kumu-cache')).toBe('BYPASS');
    expect(privateScene.headers.get('cache-control')).toContain('no-store');
    for (const visibility of ['unlisted', 'public']) {
      expect((await call(`/api/decks/${p.deckId}`, authenticated('PATCH', { visibility }))).status).toBe(200);
      const html = await call('/s/access-test');
      expect(html.status).toBe(200);
      expect((await html.text()).includes('noindex,nofollow')).toBe(visibility === 'unlisted');
      expect((await call(sceneUrl)).status).toBe(200);
    }
    const cached = await call(sceneUrl);
    expect(cached.headers.get('x-kumu-cache')).toBe('HIT');
    expect(cached.headers.get('cache-control')).toContain('no-store');
    await call(`/api/decks/${p.deckId}`, authenticated('PATCH', { visibility: 'private' }));
    expect((await call(sceneUrl)).status).toBe(404);
    await call(`/api/decks/${p.deckId}`, authenticated('DELETE'));
    expect((await call(sceneUrl, authenticated())).status).toBe(404);
    expect((await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deck_revisions WHERE deck_id = ?').bind(p.deckId).first())?.n).toBe(0);
  });

  it('キャッシュ済みの旧ビルドは再デプロイ後に所有者だけが取得できる', async () => {
    const p = await prepare({ visibility: 'public' });
    const first = await push(p.deckId, p.token, bundle('old content'));
    expect(first.status).toBe(201);
    const old = await first.json() as { buildHash: string; activeRevId: string };
    const oldPath = `/r/${p.deckId}/${old.buildHash}/scene.json`;
    expect((await call(oldPath)).status).toBe(200);
    expect((await call(oldPath)).headers.get('x-kumu-cache')).toBe('HIT');
    const next = await push(p.deckId, apiKey, { ...bundle('new content'), expectedRevId: old.activeRevId });
    expect(next.status).toBe(201);
    const current = await next.json() as { buildHash: string };
    for (const visibility of ['public', 'unlisted']) {
      await call(`/api/decks/${p.deckId}`, authenticated('PATCH', { visibility }));
      expect((await call(oldPath)).status).toBe(404);
      const owner = await call(oldPath, authenticated());
      expect(owner.status).toBe(200); expect(owner.headers.get('x-kumu-cache')).toBe('BYPASS');
      expect((await call(`/r/${p.deckId}/${current.buildHash}/scene.json`)).status).toBe(200);
    }
  });

  it('パス脱出・ローカル画像・任意 composer・サイズ上限を拒否する', async () => {
    const p = await prepare();
    const badPath = await push(p.deckId, p.token, { entry: '../deck.json', files: { '../deck.json': '{}' } });
    expect(badPath.status).toBe(422);
    expect((await push(p.deckId, p.token, { ...bundle(), composer: 'evil.js' })).status).toBe(400);
    const local = bundle(); local.files['page.json'] = JSON.stringify({ apiVersion: 'slides/v1', kind: 'page', title: 'x', body: [{ type: 'image', src: 'missing.png' }] });
    const image = await push(p.deckId, p.token, local);
    expect(image.status).toBe(422); expect(await image.text()).toContain('ローカル画像');
    expect((await push(p.deckId, p.token, { ...bundle(), files: { 'deck.json': 'x'.repeat(512 * 1024 + 1) } })).status).toBe(422);
    expect((await push(p.deckId, p.token, { padding: 'x'.repeat(4 * 1024 * 1024) })).status).toBe(413);
  });

  it('code.json の画像サンプルをコンパイルし、実際のローカル画像は拒否する', async () => {
    const p = await prepare(), value = bundle();
    const page = { apiVersion: 'slides/v1', kind: 'page', title: 'JSON example', body: [{ type: 'code', json: { type: 'image', src: 'example.png', background: { src: 'background.png' } } }] };
    value.files['page.json'] = JSON.stringify(page);
    const accepted = await push(p.deckId, p.token, { ...value, dryRun: true });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    value.files['page.json'] = JSON.stringify({ ...page, body: [...page.body, { type: 'image', src: 'actual.png', h: 2 }] });
    const rejected = await push(p.deckId, p.token, { ...value, dryRun: true });
    expect(rejected.status).toBe(422); expect(await rejected.text()).toContain('ローカル画像');
  });

  it('デプロイでもファイルに分かれた 32 段のデッキを受け付ける', async () => {
    const p = await prepare(), files: Record<string, string> = {};
    for (let i = 0; i < 32; i++) files[`deck-${i}.json`] = JSON.stringify({ apiVersion: 'slides/v1', kind: 'deck', name: 'Depth', theme_name: 'white', pages: [i === 31 ? 'page.json' : `deck-${i + 1}.json`] });
    files['page.json'] = bundle().files['page.json'];
    const accepted = await push(p.deckId, p.token, { entry: 'deck-0.json', files, dryRun: true });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    files['deck-32.json'] = files['deck-31.json'];
    files['deck-31.json'] = JSON.stringify({ ...cover(), pages: ['deck-32.json'] });
    const rejected = await push(p.deckId, p.token, { entry: 'deck-0.json', files, dryRun: true });
    expect(rejected.status).toBe(422); expect(await rejected.text()).toContain('32 段');
  });

  it('容量超過では D1 をロールバックする', async () => {
    const p = await prepare({ slug: 'quota-test' });
    await bindings.DB.prepare('UPDATE storage_accounts SET max_bytes = used_bytes + 1 WHERE owner_id = ?').bind(userId).run();
    expect((await push(p.deckId, p.token, bundle())).status).toBe(413);
    expect(await bindings.DB.prepare('SELECT id FROM decks WHERE id = ?').bind(p.deckId).first()).toBeNull();
    expect((await bindings.DB.prepare('SELECT used_at FROM deploy_tokens WHERE token_hash = ?').bind(await sha256(p.token)).first())?.used_at).toBeNull();
  });

  it('別ユーザーの読み取り・変更・削除とトークンの対象外デプロイを拒否する', async () => {
    const p = await prepare({ slug: 'owner-only' });
    expect((await push(p.deckId, p.token, bundle())).status).toBe(201);
    const other = await call('/api/auth/sign-up/email', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Other', email: 'other@example.com', password: 'another-local-test-password' }) });
    expect(other.status).toBe(200);
    const otherCookie = other.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const request = authenticated(method, method === 'PATCH' ? { visibility: 'public' } : undefined);
      request.headers = { ...request.headers, cookie: otherCookie };
      expect((await call(`/api/decks/${p.deckId}`, request)).status).toBe(404);
    }
    expect((await call('/s/owner-only', { headers: { cookie: otherCookie } })).status).toBe(404);
    const otherId = (await other.json() as { user: { id: string } }).user.id;
    const token = await prepareDeploy(bindings, otherId, {});
    expect((await push(p.deckId, token.token, bundle())).status).toBe(401);
    await bindings.DB.prepare('UPDATE deploy_tokens SET expires_at = 0 WHERE token_hash = ?').bind(await sha256(token.token)).run();
    expect((await push(token.deckId, token.token, bundle())).status).toBe(401);
  });

  it('API Key の更新は期待リビジョンを必須にする', async () => {
    const p = await prepare(); expect((await push(p.deckId, p.token, bundle())).status).toBe(201);
    const deck = await (await call(`/api/decks/${p.deckId}`, authenticated())).json() as { activeRevId: string };
    const before = await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deploy_tokens').first();
    expect((await push(p.deckId, apiKey, bundle('key update'))).status).toBe(428);
    expect((await push(p.deckId, apiKey, { ...bundle('key update'), expectedRevId: deck.activeRevId, dryRun: true })).status).toBe(200);
    const updated = await push(p.deckId, apiKey, { ...bundle('key update'), expectedRevId: deck.activeRevId });
    expect(updated.status).toBe(201);
    const current = await updated.json() as { activeRevId: string };
    const unchanged = await push(p.deckId, apiKey, { ...bundle('key update'), expectedRevId: current.activeRevId });
    expect(unchanged.status).toBe(200); expect(await unchanged.json()).toMatchObject({ unchanged: true, activeRevId: current.activeRevId });
    expect((await push(p.deckId, apiKey, { ...bundle('stale'), expectedRevId: deck.activeRevId })).status).toBe(409);
    expect(await bindings.DB.prepare('SELECT COUNT(*) AS n FROM deploy_tokens').first()).toEqual(before);
  });

  it('Static Assets からなくなった過去の Viewer を R2 から配信する', async () => {
    const path = `/assets/kumu-viewer-${'a'.repeat(40)}-${'b'.repeat(16)}.js`;
    await bindings.BUCKET.put(`viewer${path}`, 'console.log("old viewer");', { httpMetadata: { contentType: 'text/javascript' } });
    const response = await call(path);
    expect(response.status).toBe(200); expect(await response.text()).toBe('console.log("old viewer");');
    expect(response.headers.get('cache-control')).toContain('immutable');
  });
});

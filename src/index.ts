import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import type { AppBindings, AppEnv } from './env';
import { createAuth, identify } from './auth';
import { originOf, rateLimit } from './db/decks';
import { deploy } from './routes/deploy';
import { viewer } from './routes/viewer';
import { api } from './routes/api';
import { handleMcp } from './mcp/server';
import { appPage } from './web/html';
import assets from './generated/assets.json';
import { LIMITS } from './shared/protocol';

const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https:; connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  await next();
});

// デプロイは専用ルート内で認証してから本文サイズを検証する。
app.route('/', deploy);
app.use('*', bodyLimit({ maxSize: LIMITS.bundleBytes, onError: c => c.json({ error: '送信サイズは 4 MB 以下にしてください' }, 413) }));

app.get('/health', c => c.json({ ok: true }));
app.get('/api/info', c => c.json({ serverKumuCommit: assets.kumuCommit, cliUrl: `${originOf(c.env)}${assets.cli}` }));
app.get('/.well-known/oauth-authorization-server', c => oauthProviderAuthServerMetadata(createAuth(c.env))(c.req.raw));
app.get('/.well-known/oauth-authorization-server/api/auth', c => oauthProviderAuthServerMetadata(createAuth(c.env))(c.req.raw));
app.get('/.well-known/oauth-protected-resource', c => c.json({ resource: `${originOf(c.env)}/mcp`, authorization_servers: [`${originOf(c.env)}/api/auth`], scopes_supported: ['decks:write', 'offline_access'], bearer_methods_supported: ['header'] }));
app.get('/.well-known/oauth-protected-resource/mcp', c => c.json({ resource: `${originOf(c.env)}/mcp`, authorization_servers: [`${originOf(c.env)}/api/auth`], scopes_supported: ['decks:write', 'offline_access'], bearer_methods_supported: ['header'] }));
app.on(['GET', 'POST'], '/api/auth/*', c => createAuth(c.env).handler(c.req.raw));
app.all('/mcp', async c => {
  if (c.req.header('origin') && c.req.header('origin') !== originOf(c.env)) return c.json({ error: 'Origin が許可されていません' }, 403);
  const principal = await identify(c.env, c.req.raw, false);
  if (!principal) {
    c.header('WWW-Authenticate', `Bearer resource_metadata="${originOf(c.env)}/.well-known/oauth-protected-resource/mcp", scope="decks:write"`);
    return c.json({ error: 'OAuth または API Key が必要です' }, 401);
  }
  await rateLimit(c.env, `mcp:${principal.id}`, 120);
  return handleMcp(c.env, c.req.raw, principal.id);
});
app.route('/', viewer);
app.route('/', api);

app.get('/', async c => c.redirect((await identify(c.env, c.req.raw)) ? '/app' : '/login'));
app.get('/app', async c => (await identify(c.env, c.req.raw)) ? c.html(appPage('app', !!c.env.GITHUB_CLIENT_ID, false)) : c.redirect('/login'));
app.get('/login', c => c.html(appPage('login', !!c.env.GITHUB_CLIENT_ID, c.env.ALLOW_EMAIL_SIGNUP === 'true' && ['localhost', '127.0.0.1'].includes(new URL(c.env.BETTER_AUTH_URL).hostname))));
app.get('/consent', async c => (await identify(c.env, c.req.raw)) ? c.html(appPage('consent', false, false)) : c.redirect(`/login${new URL(c.req.url).search}`));
app.get('/assets/*', async c => {
  let response = await c.env.ASSETS.fetch(c.req.raw);
  if (response.status === 404 && /^\/assets\/kumu-viewer-[a-f0-9]{40}-[a-f0-9]{16}\.js$/.test(c.req.path)) {
    const key = new Request(new URL(c.req.path, originOf(c.env)));
    const cached = await caches.default.match(key);
    if (cached) response = cached;
    else {
      const old = await c.env.BUCKET.get(`viewer${c.req.path}`);
      if (old) {
        response = new Response(old.body, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' } });
        c.executionCtx.waitUntil(caches.default.put(key, response.clone()));
      }
    }
  }
  const headers = new Headers(response.headers);
  if (response.ok && /-[a-f0-9]{16}\.\w+$/.test(c.req.path)) headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return new Response(response.body, { status: response.status, headers });
});
app.get('/cli/*', async c => {
  const response = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(response.headers);
  if (response.ok) headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return new Response(response.body, { status: response.status, headers });
});
app.notFound(c => c.json({ error: '見つかりません' }, 404));
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  if (error instanceof ZodError) return c.json({ error: '入力を確認してください', details: error.issues }, 400);
  if (error instanceof SyntaxError) return c.json({ error: 'JSON が不正です' }, 400);
  const message = `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`;
  if (message.includes('UNIQUE constraint failed: decks.slug')) return c.json({ error: 'slug が使用されています。別の slug を指定してください' }, 409);
  if (message.includes('QUOTA_EXCEEDED')) return c.json({ error: 'デッキ数または保存容量の上限です。不要なデッキを削除してください' }, 413);
  console.error(JSON.stringify({ event: 'request_failed', type: error.name, path: c.req.path }));
  return c.json({ error: '処理できませんでした。時間をおいて再実行してください' }, 500);
});

export { app };
export default {
  fetch: app.fetch,
  async scheduled(_event, env, _ctx) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM deploy_tokens WHERE expires_at < ?').bind(Date.now()),
      env.DB.prepare('DELETE FROM request_limits WHERE expires_at < ?').bind(Date.now()),
      env.DB.prepare('DELETE FROM rateLimit WHERE lastRequest < ?').bind(Date.now() - 24 * 60 * 60 * 1000),
    ]);
  },
} satisfies ExportedHandler<AppBindings>;

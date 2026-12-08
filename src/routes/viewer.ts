import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { Deck } from '../db/decks';
import { originOf } from '../db/decks';
import { identify } from '../auth';
import { escapeHtml, page } from '../web/html';

export const viewer = new Hono<AppEnv>();

viewer.get('/s/:slug', async c => {
  const deck = await c.env.DB.prepare('SELECT * FROM decks WHERE slug = ?').bind(c.req.param('slug')).first<Deck>();
  if (!deck?.active_rev_id) return c.notFound();
  if (deck.visibility === 'private' && (await identify(c.env, c.req.raw))?.id !== deck.owner_id) return c.notFound();
  c.header('Cache-Control', 'private, no-store');
  return c.html(page(deck.title, `<main id="viewer" data-scene="/r/${deck.id}/${deck.active_build_hash}/scene.json" aria-label="${escapeHtml(deck.title)}"><p role="status">スライドを読み込んでいます…</p></main>`, deck.viewer_path, deck.visibility === 'public'));
});

viewer.get('/r/:deckId/:hash/scene.json', async c => {
  if (!/^[a-f0-9]{64}$/.test(c.req.param('hash'))) return c.notFound();
  // キャッシュより先に現在の公開範囲を読む。非公開化・削除を全 PoP で反映する。
  const deck = await c.env.DB.prepare('SELECT d.* FROM decks d JOIN deck_revisions r ON r.deck_id = d.id WHERE d.id = ? AND r.build_hash = ? LIMIT 1')
    .bind(c.req.param('deckId'), c.req.param('hash')).first<Deck>();
  if (!deck) return c.notFound();
  const cacheable = deck.visibility !== 'private' && deck.active_build_hash === c.req.param('hash');
  if (!cacheable && (await identify(c.env, c.req.raw))?.id !== deck.owner_id) return c.notFound();
  const key = new Request(new URL(c.req.path, originOf(c.env)));
  let response: Response | undefined;
  let hit = false;
  if (cacheable) { response = await caches.default.match(key); hit = !!response; }
  if (!response) {
    const object = await c.env.BUCKET.get(`builds/${deck.id}/${c.req.param('hash')}/scene.json`);
    if (!object) return c.notFound();
    response = new Response(object.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable', etag: object.httpEtag } });
    if (cacheable) c.executionCtx.waitUntil(caches.default.put(key, response.clone()));
  }
  const headers = new Headers(response.headers);
  // ブラウザは毎回認可を確認し、内容本体だけを内部 Cache API に長期保存する。
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Kumu-Cache', !cacheable ? 'BYPASS' : hit ? 'HIT' : 'MISS');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { headers });
});

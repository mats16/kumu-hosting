import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../env';
import { identify } from '../auth';
import { describe, ownedDeck, rateLimit, type Deck, type DeployToken } from '../db/decks';
import { compileBundle } from '../kumu/compile';
import { canonicalJson, sha256 } from '../kumu/hash';
import { bundleInput, LIMITS } from '../shared/protocol';
import assets from '../generated/assets.json';

export const deploy = new Hono<AppEnv & { Variables: { deployment: { token: DeployToken | null; apiDeck: Deck | null } } }>();
deploy.post('/api/decks/:id/deploy', async (c, next) => {
  const id = c.req.param('id');
  const bearer = /^Bearer ([^\s]+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!bearer) throw new HTTPException(401, { message: 'デプロイトークンまたは API Key が必要です' });
  const tokenHash = await sha256(bearer);
  const token = await c.env.DB.prepare('SELECT * FROM deploy_tokens WHERE token_hash = ? AND deck_id = ?').bind(tokenHash, id).first<DeployToken>();
  let apiDeck: Deck | null = null;
  if (token) {
    if (token.used_at !== null || token.expires_at <= Date.now()) throw new HTTPException(401, { message: 'トークンが期限切れか使用済みです。prepare_deploy を再実行してください' });
  } else {
    const principal = await identify(c.env, c.req.raw, false);
    if (!principal || principal.kind !== 'api-key') throw new HTTPException(401, { message: 'トークンが無効です' });
    apiDeck = await ownedDeck(c.env, principal.id, id);
  }
  await rateLimit(c.env, `deploy:${token?.owner_id ?? apiDeck!.owner_id}`, 20);
  c.set('deployment', { token, apiDeck });
  await next();
}, bodyLimit({ maxSize: LIMITS.bundleBytes, onError: c => c.json({ error: '送信サイズは 4 MB 以下にしてください' }, 413) }), async c => {
  const id = c.req.param('id');
  const { token, apiDeck } = c.get('deployment');
  const ownerId = token?.owner_id ?? apiDeck!.owner_id;
  let json: unknown;
  try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer())); }
  catch { throw new HTTPException(400, { message: 'UTF-8 の JSON を送信してください' }); }
  const body = bundleInput.parse(json);
  if (!token) {
    if (!body.expectedRevId) throw new HTTPException(428, { message: 'API Key による更新には expectedRevId が必要です。先にデッキの現在の版を取得してください' });
    if (body.expectedRevId !== apiDeck!.active_rev_id) throw new HTTPException(409, { message: 'デッキが更新されています。現在の版を取得してください' });
  }
  const creating = token?.mode === 'create';
  const expectedRevId = token ? token.expected_rev_id : body.expectedRevId!;
  if (token && body.expectedRevId && body.expectedRevId !== expectedRevId) throw new HTTPException(409, { message: 'expectedRevId がトークン発行時と異なります' });
  if (body.cliKumuCommit && body.cliKumuCommit !== assets.kumuCommit) throw new HTTPException(409, { message: 'CLI とサーバーの kumu commit が異なります。prepare_deploy を再実行してください' });
  const result = await compileBundle(body).catch(error => { throw new HTTPException(422, { message: error.message }); });
  const errorCount = result.diagnostics.filter(d => d.severity === 'error').length;
  if (!result.scene || errorCount) return c.json({ deployed: false, diagnostics: result.diagnostics, serverKumuCommit: assets.kumuCommit }, 422);
  const scene = result.scene;
  const srcJson = canonicalJson({ entry: body.entry, files: body.files });
  const sceneJson = canonicalJson(scene);
  const diagnosticsJson = canonicalJson(result.diagnostics);
  const srcHash = await sha256(srcJson);
  const buildHash = await sha256(canonicalJson({ srcHash, composer: body.composer, copyright: body.copyright, company: body.company, kumuCommit: assets.kumuCommit, sceneHash: await sha256(sceneJson), diagnosticsHash: await sha256(diagnosticsJson) }));
  const current = creating ? null : await ownedDeck(c.env, ownerId, id);
  if (current && current.active_rev_id !== expectedRevId) {
    if (token && !body.dryRun) await c.env.DB.prepare('UPDATE deploy_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(Date.now(), token.token_hash).run();
    throw new HTTPException(409, { message: `競合しました。現在の版: ${current.active_rev_id}` });
  }
  if (body.dryRun) return c.json({ deployed: false, dryRun: true, diagnostics: result.diagnostics, srcHash, buildHash, pageCount: scene.pages.length, previousPageCount: current?.page_count ?? 0, changed: current?.active_build_hash !== buildHash, serverKumuCommit: assets.kumuCommit });

  const revId = crypto.randomUUID(), claimId = crypto.randomUUID(), now = Date.now();
  const claimed = token ? 'EXISTS (SELECT 1 FROM deploy_tokens WHERE token_hash = ? AND claim_id = ?)' : '1 = 1';
  const claimBindings = token ? [token.token_hash, claimId] : [];
  const statements = token ? [c.env.DB.prepare('UPDATE deploy_tokens SET used_at = ?, claim_id = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').bind(now, claimId, token.token_hash, now)] : [];
  if (current?.active_build_hash === buildHash) {
    // 同一内容でも CAS とトークン獲得を確認し、並行更新を上書きしない。
    statements.push(c.env.DB.prepare(`UPDATE decks SET active_rev_id = active_rev_id WHERE id = ? AND active_rev_id = ? AND ${claimed}`).bind(id, expectedRevId, ...claimBindings));
    const saved = await c.env.DB.batch(statements);
    if (saved[saved.length - 1].meta.changes === 0) throw new HTTPException(409, { message: '競合または使用済みトークンです。prepare_deploy を再実行してください' });
    return c.json({ deployed: false, unchanged: true, ...describe(c.env, current), diagnostics: result.diagnostics, srcHash, buildHash, serverKumuCommit: assets.kumuCommit });
  }

  // 新しいチェックアウトから Worker を更新しても、過去の IR を描く Viewer を残す。
  const viewerKey = `viewer${assets.viewer}`;
  if (!await c.env.BUCKET.head(viewerKey)) {
    const viewer = await c.env.ASSETS.fetch(new Request(new URL(assets.viewer, c.env.BETTER_AUTH_URL)));
    if (!viewer.ok || !viewer.body) throw new HTTPException(503, { message: 'Viewer を取得できません。ビルドと配置を確認してください' });
    await c.env.BUCKET.put(viewerKey, viewer.body, { httpMetadata: { contentType: 'text/javascript; charset=utf-8' } });
  }
  await Promise.all([
    c.env.BUCKET.put(`src/${id}/${srcHash}.json`, srcJson, { httpMetadata: { contentType: 'application/json' } }),
    c.env.BUCKET.put(`builds/${id}/${buildHash}/scene.json`, sceneJson, { httpMetadata: { contentType: 'application/json' } }),
    c.env.BUCKET.put(`builds/${id}/${buildHash}/diagnostics.json`, diagnosticsJson, { httpMetadata: { contentType: 'application/json' } }),
  ]);
  if (creating) {
    statements.push(c.env.DB.prepare(`INSERT INTO decks (id, owner_id, slug, title, visibility, composer, copyright, company, active_rev_id, active_src_hash, active_build_hash, kumu_commit, viewer_path, page_count, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${claimed}`)
      .bind(id, ownerId, token.initial_slug, scene.title, token.initial_visibility, body.composer, body.copyright, body.company, revId, srcHash, buildHash, assets.kumuCommit, assets.viewer, scene.pages.length, now, now, ...claimBindings));
  } else {
    // 新規分を含め直近 10 件。容量検査の前に解放し、失敗時は削除も巻き戻す。
    statements.push(c.env.DB.prepare(`DELETE FROM deck_revisions WHERE deck_id = ? AND id NOT IN (SELECT id FROM deck_revisions WHERE deck_id = ? ORDER BY (id = ?) DESC, created_at DESC, rowid DESC LIMIT 9) AND EXISTS (SELECT 1 FROM decks WHERE id = ? AND active_rev_id = ?) AND ${claimed}`)
      .bind(id, id, expectedRevId, id, expectedRevId, ...claimBindings));
  }
  const revisionIndex = statements.length;
  statements.push(c.env.DB.prepare(`INSERT INTO deck_revisions (id, deck_id, owner_id, parent_rev_id, src_hash, build_hash, kumu_commit, viewer_path, composer, copyright, company, page_count, error_count, warn_count, storage_bytes, created_at) SELECT ?, id, owner_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM decks WHERE id = ? AND active_rev_id = ? AND ${claimed}`)
    .bind(revId, expectedRevId, srcHash, buildHash, assets.kumuCommit, assets.viewer, body.composer, body.copyright, body.company, scene.pages.length, errorCount, result.diagnostics.filter(d => d.severity === 'warn').length, new TextEncoder().encode(srcJson + sceneJson + diagnosticsJson).byteLength, now, id, creating ? revId : expectedRevId, ...claimBindings));
  if (!creating) {
    statements.push(c.env.DB.prepare(`UPDATE decks SET active_rev_id = ?, active_src_hash = ?, active_build_hash = ?, kumu_commit = ?, viewer_path = ?, title = ?, page_count = ?, composer = ?, copyright = ?, company = ?, updated_at = ? WHERE id = ? AND active_rev_id = ? AND EXISTS (SELECT 1 FROM deck_revisions WHERE id = ?) AND ${claimed}`)
      .bind(revId, srcHash, buildHash, assets.kumuCommit, assets.viewer, scene.title, scene.pages.length, body.composer, body.copyright, body.company, now, id, expectedRevId, revId, ...claimBindings));
  }
  const saved = await c.env.DB.batch(statements);
  if (saved[revisionIndex].meta.changes === 0) {
    const latest = await c.env.DB.prepare('SELECT active_rev_id FROM decks WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
    return c.json({ error: '競合または使用済みトークンです。prepare_deploy を再実行してください', currentRevision: latest?.active_rev_id ?? null }, 409);
  }
  return c.json({ deployed: true, ...describe(c.env, await ownedDeck(c.env, ownerId, id)), diagnostics: result.diagnostics, srcHash, buildHash, serverKumuCommit: assets.kumuCommit }, 201);
});

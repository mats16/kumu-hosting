import { HTTPException } from 'hono/http-exception';
import type { z } from 'zod';
import assets from '../generated/assets.json';
import type { AppBindings } from '../env';
import { randomToken, sha256 } from '../kumu/hash';
import { prepareInput, updateInput } from '../shared/protocol';

export type Deck = {
  id: string; owner_id: string; slug: string; title: string; visibility: 'private' | 'unlisted' | 'public';
  composer: 'default' | 'sharp'; copyright: string; company: string; active_rev_id: string;
  active_src_hash: string; active_build_hash: string; kumu_commit: string; viewer_path: string;
  page_count: number; created_at: number; updated_at: number;
};
export type DeployToken = {
  token_hash: string; deck_id: string; owner_id: string; mode: 'create' | 'update'; expected_rev_id: string | null;
  initial_slug: string | null; initial_visibility: Deck['visibility'] | null; expires_at: number; used_at: number | null;
};

export const originOf = (env: AppBindings) => new URL(env.BETTER_AUTH_URL).origin;
export function describe(env: AppBindings, deck: Deck) {
  return { deckId: deck.id, slug: deck.slug, title: deck.title, visibility: deck.visibility, pageCount: deck.page_count, activeRevId: deck.active_rev_id, kumuCommit: deck.kumu_commit, url: `${originOf(env)}/s/${deck.slug}`, updatedAt: deck.updated_at };
}

export async function ownedDeck(env: AppBindings, owner: string, id: string): Promise<Deck> {
  const deck = await env.DB.prepare('SELECT * FROM decks WHERE id = ? AND owner_id = ?').bind(id, owner).first<Deck>();
  if (!deck) throw new HTTPException(404, { message: 'デッキが見つかりません' });
  return deck;
}

export async function rateLimit(env: AppBindings, key: string, max = 60): Promise<void> {
  const bucket = Math.floor(Date.now() / 60_000);
  const row = await env.DB.prepare('INSERT INTO request_limits (key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count')
    .bind(`${key}:${bucket}`, (bucket + 1) * 60_000).first<{ count: number }>();
  if (!row || row.count > max) throw new HTTPException(429, { message: 'リクエスト上限です。1 分後に再実行してください' });
}

export async function prepareDeploy(env: AppBindings, owner: string, input: z.infer<typeof prepareInput>) {
  const deck = input.deckId ? await ownedDeck(env, owner, input.deckId) : null;
  if (deck && (input.slug !== undefined || input.visibility !== undefined)) throw new HTTPException(400, { message: '更新時の slug・公開範囲は kumu_update_deck で変更してください' });
  const id = deck?.id ?? crypto.randomUUID();
  const token = randomToken();
  const tokenHash = await sha256(token);
  const expiresAt = Date.now() + 10 * 60_000;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM deploy_tokens WHERE expires_at < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO storage_accounts (owner_id, max_bytes, max_decks) VALUES (?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET max_bytes = excluded.max_bytes, max_decks = excluded.max_decks')
      .bind(owner, Number(env.MAX_STORAGE_BYTES_PER_USER), Number(env.MAX_DECKS_PER_USER)),
    env.DB.prepare('INSERT INTO deploy_tokens (token_hash, deck_id, owner_id, mode, expected_rev_id, initial_slug, initial_visibility, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(tokenHash, id, owner, deck ? 'update' : 'create', deck?.active_rev_id ?? null, deck ? null : input.slug ?? id, deck ? null : input.visibility ?? 'private', expiresAt),
  ]);
  const deployUrl = `${originOf(env)}/api/decks/${id}/deploy`;
  const command = `KUMU_DEPLOY_TOKEN='${token}' npx --yes '${originOf(env)}${assets.cli}' push deck.json --url '${deployUrl}' --server-commit '${assets.kumuCommit}'`;
  return { deckId: id, deployUrl, token, expiresAt, expectedRevId: deck?.active_rev_id ?? null, serverKumuCommit: assets.kumuCommit, command };
}

export async function listDecks(env: AppBindings, owner: string, offset = 0) {
  const rows = await env.DB.prepare('SELECT * FROM decks WHERE owner_id = ? ORDER BY updated_at DESC, id LIMIT 51 OFFSET ?').bind(owner, offset).all<Deck>();
  return { decks: rows.results.slice(0, 50).map(d => describe(env, d)), nextOffset: rows.results.length > 50 ? offset + 50 : null, serverKumuCommit: assets.kumuCommit };
}

export async function getDeck(env: AppBindings, owner: string, id: string) {
  const deck = await ownedDeck(env, owner, id);
  const ds = await env.BUCKET.get(`builds/${id}/${deck.active_build_hash}/diagnostics.json`);
  return { ...describe(env, deck), diagnostics: ds ? await ds.json() : [], serverKumuCommit: assets.kumuCommit };
}

export async function updateDeck(env: AppBindings, owner: string, id: string, input: z.infer<typeof updateInput>) {
  await ownedDeck(env, owner, id);
  await env.DB.prepare('UPDATE decks SET slug = COALESCE(?, slug), visibility = COALESCE(?, visibility), updated_at = ? WHERE id = ? AND owner_id = ?')
    .bind(input.slug ?? null, input.visibility ?? null, Date.now(), id, owner).run();
  return describe(env, await ownedDeck(env, owner, id));
}

export async function deleteDeck(env: AppBindings, owner: string, id: string) {
  await ownedDeck(env, owner, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM deploy_tokens WHERE deck_id = ? AND owner_id = ?').bind(id, owner),
    env.DB.prepare('DELETE FROM decks WHERE id = ? AND owner_id = ?').bind(id, owner),
  ]);
  return { deckId: id, deleted: true };
}

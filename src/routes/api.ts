import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { createAuth, identify } from '../auth';
import { deleteDeck, getDeck, listDecks, originOf, prepareDeploy, rateLimit, updateDeck } from '../db/decks';
import { prepareInput, updateInput } from '../shared/protocol';

export const api = new Hono<AppEnv>();
api.use('/api/*', async (c, next) => {
  const principal = await identify(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'ログインまたは Bearer API Key が必要です' });
  if (principal.kind === 'session' && !['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== originOf(c.env)) throw new HTTPException(403, { message: '同一オリジンから実行してください' });
  c.set('principal', principal);
  await rateLimit(c.env, `api:${principal.id}`, 120);
  await next();
});
api.get('/api/me', c => c.json({ userId: c.get('principal').id }));
api.post('/api/deployments/prepare', async c => c.json(await prepareDeploy(c.env, c.get('principal').id, prepareInput.parse(await c.req.json())), 201));
api.get('/api/decks', async c => c.json(await listDecks(c.env, c.get('principal').id, z.coerce.number().int().min(0).max(10000).parse(c.req.query('offset') ?? 0))));
api.get('/api/decks/:id', async c => c.json(await getDeck(c.env, c.get('principal').id, c.req.param('id'))));
api.patch('/api/decks/:id', async c => c.json(await updateDeck(c.env, c.get('principal').id, c.req.param('id'), updateInput.parse(await c.req.json()))));
api.delete('/api/decks/:id', async c => c.json(await deleteDeck(c.env, c.get('principal').id, c.req.param('id'))));

api.use('/api/keys*', async (c, next) => {
  if (c.get('principal').kind !== 'session') throw new HTTPException(403, { message: 'API Key の管理は Web ログインで実行してください' });
  await next();
});
api.get('/api/keys', async c => c.json(await createAuth(c.env).api.listApiKeys({ headers: c.req.raw.headers })));
api.post('/api/keys', async c => {
  const input = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(await c.req.json());
  return c.json(await createAuth(c.env).api.createApiKey({ headers: c.req.raw.headers, body: { name: input.name } }), 201);
});
api.delete('/api/keys/:id', async c => c.json(await createAuth(c.env).api.deleteApiKey({ headers: c.req.raw.headers, body: { keyId: c.req.param('id') } })));

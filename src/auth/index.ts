import { betterAuth } from 'better-auth/minimal';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/d1';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { HTTPException } from 'hono/http-exception';
import type { AppBindings, Principal } from '../env';
import * as schema from '../db/auth-schema';
import { authOptions } from './options';

export function createAuth(env: AppBindings) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) throw new HTTPException(503, { message: '認証の設定が完了していません' });
  const origin = new URL(env.BETTER_AUTH_URL).origin;
  return betterAuth({
    ...authOptions(origin), secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzle(env.DB, { schema }), { provider: 'sqlite', schema }),
    emailAndPassword: { enabled: true, disableSignUp: env.ALLOW_EMAIL_SIGNUP !== 'true' || !['localhost', '127.0.0.1'].includes(new URL(origin).hostname) },
    socialProviders: env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? { github: { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET } } : {},
    trustedOrigins: [origin],
    advanced: { ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] } },
    session: { cookieCache: { enabled: false } },
    logger: { level: 'error' },
  });
}

export async function identify(env: AppBindings, request: Request, allowSession = true): Promise<Principal | null> {
  const auth = createAuth(env);
  const authorization = request.headers.get('authorization');
  if (authorization) {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!match) return null;
    const token = match[1];
    if (token.split('.').length === 3) {
      try {
        const origin = new URL(env.BETTER_AUTH_URL).origin;
        const keys = await auth.api.getJwks();
        const { payload } = await jwtVerify(token, createLocalJWKSet(keys), { issuer: `${origin}/api/auth`, audience: `${origin}/mcp`, algorithms: ['EdDSA'] });
        if (payload.sub && typeof payload.scope === 'string' && payload.scope.split(' ').includes('decks:write')) {
          const user = await env.DB.prepare('SELECT id FROM user WHERE id = ?').bind(payload.sub).first();
          if (user) return { id: payload.sub, kind: 'oauth' };
        }
      } catch { /* API Key としても発行されていないか確認する。 */ }
    }
    const result = await auth.api.verifyApiKey({ body: { key: token } });
    return result.valid && result.key ? { id: result.key.referenceId, kind: 'api-key' } : null;
  }
  if (!allowSession) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  return session ? { id: session.user.id, kind: 'session' } : null;
}

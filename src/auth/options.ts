import { apiKey } from '@better-auth/api-key';
import { oauthProvider } from '@better-auth/oauth-provider';
import { jwt } from 'better-auth/plugins';

export function authOptions(origin: string) {
  return {
    baseURL: origin,
    basePath: '/api/auth',
    rateLimit: { enabled: true, storage: 'database' as const, window: 60, max: 60 },
    plugins: [
      apiKey({
        defaultPrefix: 'kumu_', maximumNameLength: 100,
        keyExpiration: { defaultExpiresIn: 30 * 24 * 60 * 60, disableCustomExpiresTime: true },
        rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 120 },
      }),
      jwt({ jwt: { issuer: `${origin}/api/auth` } }),
      oauthProvider({
        loginPage: '/login', consentPage: '/consent',
        scopes: ['decks:write', 'offline_access'],
        resources: [{ identifier: `${origin}/mcp`, name: 'kumu hosting MCP', allowedScopes: ['decks:write', 'offline_access'], accessTokenTtl: 900 }],
        enforcePerClientResources: true,
        clientRegistrationDefaultResources: [`${origin}/mcp`],
        grantTypes: ['authorization_code', 'refresh_token'],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: 'infer',
        clientRegistrationRequirePKCE: true,
        accessTokenExpiresIn: 900,
      }),
    ],
  };
}

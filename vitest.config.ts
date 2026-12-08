import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'node', include: ['test/collect.test.ts', 'test/setup.test.ts', 'test/web.test.ts'], environment: 'node' } },
      {
        plugins: [cloudflareTest({
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: { bindings: { BETTER_AUTH_SECRET: 'local-test-secret-only-32-characters-minimum', ALLOW_EMAIL_SIGNUP: 'true' } },
        })],
        test: {
          name: 'workers', include: ['test/worker.test.ts'],
          provide: { migrations: await readD1Migrations('./migrations') },
        },
      },
    ],
  },
});

import type { D1Migration } from '@cloudflare/vitest-plugin';
declare module 'vitest' {
  export interface ProvidedContext { migrations: D1Migration[] }
}

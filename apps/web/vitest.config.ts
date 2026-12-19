import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest for the REST API only (route handlers are plain Request → Response functions).
 * UI tests, if any, live elsewhere; this config deliberately includes nothing but API tests.
 */
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
  test: {
    include: ['test/api/**/*.test.ts', 'app/api/**/__tests__/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 3,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: 'test', APP_URL: 'http://localhost:3000', RP_ID: 'localhost' },
  },
});

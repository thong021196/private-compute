import { defineConfig } from 'tsup';

// Workspace sources (@pc/core, @pc/protocol) are bundled; npm dependencies — including those of
// @pc/core — stay external and are installed in the runtime image (see deploy/Dockerfile.gateway).
export default defineConfig({
  entry: { main: 'src/main.ts', migrate: 'src/migrate.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: true,
  noExternal: ['@pc/core', '@pc/protocol'],
  external: ['pg', 'drizzle-orm', 'otplib', '@simplewebauthn/server', 'zod', 'jose', 'nodemailer'],
  banner: {
    js: "import { createRequire as __pcCreateRequire } from 'node:module'; const require = __pcCreateRequire(import.meta.url);",
  },
});

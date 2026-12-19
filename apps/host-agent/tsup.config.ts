import { defineConfig } from 'tsup';

// Single-file, dependency-free bundle (dist/cli.js) so installers can ship `pc-host` as one file run by Node 22.
export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: false,
  noExternal: [/.*/],
  // CommonJS dependencies (ws) call require() for Node built-ins; give the ESM bundle a real require.
  banner: {
    js: "import { createRequire as __pcCreateRequire } from 'node:module'; const require = __pcCreateRequire(import.meta.url);",
  },
});

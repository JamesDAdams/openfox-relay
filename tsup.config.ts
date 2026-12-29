import { defineConfig } from 'tsup'

export default defineConfig([
  {
    entry: { index: 'src/plugin/index.ts' },
    format: ['esm'],
    dts: true,
    clean: true,
    sourcemap: false,
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
  },
  {
    entry: { 'relay/server': 'src/relay/main.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: false,
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
    banner: { js: '#!/usr/bin/env node' },
  },
  {
    entry: { app: 'src/client/app.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: false,
    target: 'es2022',
    platform: 'browser',
    outDir: 'dist/pwa',
    publicDir: 'src/pwa',
  },
])

import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const mock = process.env.VITE_MOCK === '1';
const shim = (f: string) => fileURLToPath(new URL(`./src/mock/${f}`, import.meta.url));

export default defineConfig({
  plugins: [react()],
  // GitHub Pages serves the site from /<repo>/, so assets need that prefix in the demo build.
  base: mock ? (process.env.PAGES_BASE ?? '/') : '/',
  // The demo build reuses the server's engine and coordinator, with Node-only modules swapped for browser stand-ins.
  resolve: mock ? { alias: { 'node:crypto': shim('nodeCrypto.ts'), 'node:fs': shim('nodeFs.ts'), 'better-sqlite3': shim('sqliteStub.ts') } } : {},
  build: { target: 'es2022' },
  server: {
    port: 5173,
    fs: { allow: ['..'] },
    proxy: { '/api': process.env.BAY_API_URL ?? 'http://127.0.0.1:3000' },
  },
});

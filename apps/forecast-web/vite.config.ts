import { defineConfig } from 'vite';

// BASE_PATH is set by the GitHub Pages workflow (e.g. /dubaohangban/).
export default defineConfig({
  base: process.env.BASE_PATH ?? './',
  build: { target: 'es2022', sourcemap: false },
  test: { environment: 'node', testTimeout: 60_000 },
} as never);

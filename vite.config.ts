import { execSync } from 'node:child_process';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';

// More shows the commit and date each bundle was built from, so a phone's version can be
// checked. Vercel builds have no Git checkout and pass the commit in; local and CI builds
// read it from Git.
function buildCommit(): string {
  const vercelCommit = process.env.VERCEL_GIT_COMMIT_SHA;
  if (vercelCommit) {
    return vercelCommit.slice(0, 7);
  }
  try {
    return execSync('git rev-parse --short=7 HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'dev';
  }
}

const appVersion = buildCommit();
const appBuiltAt = new Date().toISOString();

export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](?:react|react-dom|react-router|react-router-dom|scheduler)[\\/]/ },
            { name: 'supabase', test: /node_modules[\\/]@supabase[\\/]/ },
            { name: 'echarts', test: /node_modules[\\/](?:echarts|zrender)[\\/]/, maxSize: 450_000 },
          ],
        },
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_BUILT_AT__: JSON.stringify(appBuiltAt),
  },
  plugins: [
    {
      name: 'tipledger-build-version',
      apply: 'build',
      configResolved(config) {
        config.logger.info(`TipLedger version ${appVersion}, built ${appBuiltAt}`);
      },
    },
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeManifestIcons: false,
      manifest: {
        id: '/',
        name: 'TipLedger',
        short_name: 'TipLedger',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        description: 'Private household shift and income tracker',
        theme_color: '#000000',
        background_color: '#000000',
        icons: [
          { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{css,html,ico,js,png,svg,webp,woff2}'],
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/(?:auth|rest|rpc|storage|audit|imports|exports)(?:\/|$)/],
        // There is deliberately no runtime cache: all Supabase data is private.
        runtimeCaching: [],
      },
    }),
  ],
  test: {
    environment: 'jsdom',
    exclude: ['**/node_modules/**', '**/.git/**', 'e2e/**'],
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
  },
});

import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

function normalizeBase(raw: string | undefined): string {
  const trimmed = (raw ?? '/').trim();
  if (!trimmed || trimmed === '/') return '/';
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}/`;
}

const base = normalizeBase(process.env.VITE_BASE_PATH);

// theme-color 單一來源（P33）：manifest theme_color 與 index.html meta 共用此常數，
// index.html 以 __THEME_COLOR__ 佔位、由下方 plugin 注入，避免兩處寫死漂移。
const THEME_COLOR = '#3F6A58';

export default defineConfig({
  base,
  plugins: [
    {
      name: 'theme-color-single-source',
      transformIndexHtml: (html: string) => html.replaceAll('__THEME_COLOR__', THEME_COLOR),
    },
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: '文字朗讀器',
        short_name: '文字朗讀器',
        description: '中英文護眼書卷 PWA 文字朗讀器',
        lang: 'zh-Hant',
        start_url: base,
        scope: base,
        display: 'standalone',
        theme_color: THEME_COLOR,
        background_color: '#FAF6EE',
        icons: [
          {
            src: 'icon-192.svg',
            sizes: '192x192',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
          {
            src: 'icon-512.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        // Precache 僅限 app shell（index.html、主 JS/CSS、圖示、manifest）：
        // pdf.js（含 worker）、mammoth、jszip、Readability、opencc-js
        // （F2 簡轉繁字典，僅簡體文件載入）與各格式 parser
        // 皆為匯入時才需要的 lazy chunk，排除於 precache 以縮小首次安裝體積。
        // 離線匯入取捨：這些 chunk 首次需連網載入；載入後由下方 runtime
        // CacheFirst 快取，之後離線匯入同格式才可用。若從未連網載入過，
        // 離線匯入 PDF/DOCX/EPUB/網頁會失敗（已匯入書籍的離線閱讀不受影響）。
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        globIgnores: [
          '**/assets/vendor-*.js',
          '**/assets/pdf-*.js',
          '**/assets/docx-*.js',
          '**/assets/epub-*.js',
          '**/assets/pdf.worker.*',
          '**/assets/jszip*',
        ],
        navigateFallback: `${base}index.html`,
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            // lazy chunk 檔名含 hash，CacheFirst 安全；上限避免舊版累積。
            urlPattern: /\/assets\/.*\.(?:js|mjs)$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'lazy-chunks',
              expiration: { maxEntries: 32, maxAgeSeconds: 60 * 60 * 24 * 90 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        // 給大型 lazy 依賴穩定 chunk 名，供上方 workbox globIgnores 排除 precache。
        manualChunks(id: string) {
          if (id.includes('node_modules/pdfjs-dist/')) return 'vendor-pdfjs';
          if (id.includes('node_modules/mammoth/')) return 'vendor-mammoth';
          if (id.includes('node_modules/jszip/')) return 'vendor-jszip';
          if (id.includes('node_modules/@mozilla/readability/')) return 'vendor-readability';
          if (id.includes('node_modules/opencc-js/')) return 'vendor-opencc';
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: [
      {
        find: '@reader/shared/contract',
        replacement: fileURLToPath(new URL('../shared/contract.ts', import.meta.url)),
      },
      {
        find: '@reader/shared',
        replacement: fileURLToPath(new URL('../shared/types.ts', import.meta.url)),
      },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    // pdf.ts 解構階段 0 T6：coverage 僅量測、不設門檻、不擋 CI。
    // 階段 2 起範圍擴至 parsers/pdf/**（葉模組搬移後量測不漏新檔），
    // 作為搬移風險地圖（見 docs/pdf-stage0-coverage.md）；
    // 執行：npm run coverage:pdf
    coverage: {
      provider: 'v8',
      include: ['src/parsers/pdf/**/*.ts'],
      reporter: ['text', 'json-summary', 'json'],
      reportsDirectory: './coverage',
    },
  },
});

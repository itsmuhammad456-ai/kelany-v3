import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png'],
      manifest: {
        name: 'Kelany Hotel Management System',
        short_name: 'Kelany',
        description: 'Integrated Hotel PMS + ERP Operations Platform',
        theme_color: '#0f172a',
        background_color: '#f8fafc',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        lang: 'ar',
        dir: 'rtl',
        icons: [
          {
            src: '/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable'
          },
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png'
          }
        ]
      },
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      // injectManifest: the `workbox` key is ignored under this strategy
      // — precache options live here instead (same values as before:
      // the 4 MiB cap the 2.86 MB bundle needs, same glob). The old
      // `workbox.runtimeCaching` (NetworkOnly for /api/) cannot be
      // expressed as config under injectManifest — it is coded in
      // src/sw.ts with workbox-routing instead (same behaviour).
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // QA 2026-12-27 (perf, weak reception device): precache was
        // the WHOLE app (124 entries / 3,078 KiB) on first install.
        // Heavy manager/department pages below are excluded from the
        // precache and instead runtime-cached on first visit
        // (CacheFirst on hashed /assets/ in src/sw.ts), so they still
        // work offline after being opened once, while the reception
        // shell + core pages precache as before. Only the named page
        // chunks are excluded — shared dependency chunks stay
        // precached, so every precached page remains complete offline.
        globIgnores: [
          '**/AssistantPanel-*.js',
          '**/DepartmentsPages-*.js',
          '**/SettingsPage-*.js',
          '**/AccountingPage-*.js',
          '**/ProfitDistributionPage-*.js',
          '**/ChannelsPage-*.js',
          '**/HrAttendancePage-*.js',
          '**/HrEmployeesPage-*.js',
          '**/HrPayrollPage-*.js',
          '**/HrAdvancesPage-*.js',
          '**/OperationsAdminPages-*.js',
          // QA30 (perf): manager/treasurer pages reception does not
          // open on the weak device — runtime-cached on first visit
          // like the pages above (~278 KiB off the first install).
          '**/ApprovalsPage-*.js',
          '**/ExpensesPage-*.js',
          '**/CashPage-*.js'
        ],
        // Code-splitting (route-based React.lazy in App.tsx + the vendor
        // chunk below) keeps the initial bundle small; the Workbox
        // default precache cap is 2 MiB, which the precache still
        // exceeds. 4 MiB is the standard raise.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024
      },
      devOptions: {
        enabled: true
      }
    })
  ],
  // Code-splitting: React ships as stable vendor chunks (cached across
  // deploys), while each page is its own lazy chunk (see App.tsx).
  // Function form: the object form only matches the bare 'react' /
  // 'react-dom' specifiers, and react-dom is imported as
  // 'react-dom/client', so it would stay in the entry chunk.
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react-dom')) return 'vendor-react-dom';
          if (id.includes('node_modules/react/') || id.includes('node_modules/react\\')) return 'vendor-react';
          return undefined;
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://localhost:3001',
        ws: true
      },
      '/uploads': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  }
});

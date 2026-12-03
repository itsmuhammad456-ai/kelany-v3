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
        // Bundle is 2.86 MB after the 027–037 tracks (OCR/Tesseract + HR +
        // Channels + Assistant); the Workbox default precache cap is 2 MiB,
        // which fails the build. 4 MiB is the standard raise;
        // proper code-splitting (manualChunks) is a separate later track.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024
      },
      devOptions: {
        enabled: true
      }
    })
  ],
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

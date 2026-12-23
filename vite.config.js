import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const dataProvider = (env.VITE_DATA_PROVIDER || 'real').trim().toLowerCase();
  if (mode === 'production' && dataProvider !== 'real') {
    throw new Error(
      `Security gate (OSC-001): Production build requires VITE_DATA_PROVIDER=real (got "${env.VITE_DATA_PROVIDER || ''}").`
    );
  }
  const buildId = env.VITE_OSCAR_BUILD_ID
    || env.VITE_APP_VERSION
    || env.RENDER_GIT_COMMIT
    || env.VERCEL_GIT_COMMIT_SHA
    || env.COMMIT_REF
    || `${mode}-${Date.now()}`;

  return {
    plugins: [react(), tailwindcss()],
    define: {
      'process.env.VITE_API_BASE_URL': JSON.stringify(env.VITE_API_BASE_URL),
      'process.env.VITE_APP_ENV': JSON.stringify(env.VITE_APP_ENV || mode),
      'import.meta.env.VITE_OSCAR_BUILD_ID': JSON.stringify(buildId),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('react-router')) return 'router-vendor';
            if (id.includes('framer-motion')) return 'motion-vendor';
            if (id.includes('i18next')) return 'i18n-vendor';
            if (id.includes('zustand')) return 'state-vendor';
            if (id.includes('lucide-react')) return undefined;
            if (id.includes('react') || id.includes('scheduler')) return 'react-vendor';
            if (id.includes('axios')) return 'http-vendor';
            if (id.includes('clsx') || id.includes('tailwind-merge')) return 'ui-vendor';
            return undefined;
          },
        },
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      port: 5173,
      proxy: mode === 'development' ? {
        '/api': { target: env.API_PROXY_TARGET || 'http://localhost:5000', changeOrigin: true },
      } : undefined,
    },
  };
});

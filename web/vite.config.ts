import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Built assets are served by FastAPI under /static/zg/.
// During `npm run dev`, API calls are proxied to the live site so the real auth / ask flows work.
export default defineConfig({
  base: '/static/zg/',
  plugins: [react()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three')) return 'three';
          if (id.includes('node_modules/echarts') || id.includes('node_modules/zrender')) return 'echarts';
          if (id.includes('node_modules/framer-motion') || id.includes('node_modules/motion-')) return 'motion';
        },
      },
    },
  },
  server: {
    port: 5180,
    proxy: {
      '/api': { target: 'https://hanyue.icu', changeOrigin: true, secure: true },
      '/health': { target: 'https://hanyue.icu', changeOrigin: true, secure: true },
    },
  },
});

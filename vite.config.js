import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import dotenv from 'dotenv';
import { configuredTenant, getTenantById, validateTenantAssets } from './tenants/tenant-manager.js';
import { renderSpaHtml } from './utils/renderSpaHtml.js';
import { renderRobots } from './utils/tenantPage.js';

dotenv.config();

const pinnedTenant = configuredTenant();
const tenant = pinnedTenant || getTenantById('northernlion');
const apiPort = process.env.VITE_API_PORT || process.env.API_PORT || process.env.PORT ||
  pinnedTenant?.port || 8080;

export default defineConfig({
  plugins: [react(), {
    name: 'tenant-html',
    configResolved(config) {
      validateTenantAssets(config.publicDir);
    },
    transformIndexHtml: html => renderSpaHtml(html, tenant),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: renderRobots(tenant) });
    },
    configureServer(server) {
      server.middlewares.use('/robots.txt', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain');
        res.end(renderRobots(tenant));
      });
    },
  }],
  test: {
    exclude: ['**/node_modules/**', '**/.git/**', '.claude/**', '.pi/**', '.pi-subagents/**'],
  },
  server: {
    proxy: {
      '/api': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: true,
      }
    }
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    rollupOptions: {
      // Preserve console.warn and console.error in production.
      treeshake: {
        manualPureFunctions: ['console.log', 'console.info', 'console.debug'],
      },
      output: {
        assetFileNames: 'assets/[name].[hash].[ext]'
      }
    }
  }
});

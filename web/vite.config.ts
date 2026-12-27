import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { lingui } from '@lingui/vite-plugin';

/**
 * The API port is configurable so a worktree can run its own server without
 * taking over port 8787 from the main checkout. Without this, a second checkout's
 * UI silently talks to the other checkout's backend.
 */
const apiPort = process.env.HERMIT_API_PORT || '8787';
const api = `127.0.0.1:${apiPort}`;

export default defineConfig({
  // Sharded e2e starts one Vite per shard; each gets its own dependency cache
  // so concurrent optimization does not overwrite the others' files.
  cacheDir: process.env.HERMIT_VITE_CACHE_DIR || undefined,
  define: {
    // Only the perf gate builds enable the renderer observer; release builds
    // fold it to `false` so the instrumentation and global are dropped.
    __HERMIT_PERF_OBSERVE__: JSON.stringify(process.env.HERMIT_PERF_OBSERVE === '1'),
  },
  plugins: [react(), lingui({ macroTransform: true })],
  server: {
    host: true,
    port: Number(process.env.HERMIT_WEB_PORT || 5173),
    // The e2e sandbox names its exact web origin in the server's allow-list, so
    // drifting to the next free port would make every write fail as
    // `origin not allowed`. Fail the run instead.
    strictPort: process.env.HERMIT_STRICT_PORT === '1',
    proxy: {
      '/api': { target: `http://${api}`, xfwd: true },
      // `xfwd` matters for WebSockets too: without it every proxied upgrade
      // looks like 127.0.0.1 to the server, so a remote browser on the Vite
      // port would pass the "owner key is local-only" check.
      '/ws/term': { target: `ws://${api}`, ws: true, xfwd: true },
      '/ws': { target: `ws://${api}`, ws: true, xfwd: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});

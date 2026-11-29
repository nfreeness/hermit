import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only the Electron main process and its preload bridge are bundled. The
// server and the UI ship via `desktop/stage`; nothing from the repository gets
// pulled into the bundle.
const desktop = fileURLToPath(new URL('..', import.meta.url));

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: false,
  logLevel: 'info',
};

await build({
  ...common,
  entryPoints: [path.join(desktop, 'electron', 'main.ts')],
  outfile: path.join(desktop, 'electron', 'dist', 'main.js'),
});

await build({
  ...common,
  entryPoints: [path.join(desktop, 'electron', 'preload.ts')],
  outfile: path.join(desktop, 'electron', 'dist', 'preload.js'),
});

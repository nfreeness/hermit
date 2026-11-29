import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// node-pty 1.1.0 ships prebuilt `spawn-helper` without the executable bit in
// some package managers/archives, which makes pty.spawn fail with
// "posix_spawnp failed". Restore it when present. Ignore every failure: the
// terminal is optional and node-pty may have been built from source.
try {
  if (process.platform !== 'win32') {
    const require = createRequire(import.meta.url);
    const root = path.dirname(require.resolve('node-pty/package.json'));
    const candidates = [
      path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
      path.join(root, 'build', 'Release', 'spawn-helper'),
    ];
    for (const file of candidates) {
      if (existsSync(file)) chmodSync(file, 0o755);
    }
  }
} catch {
  /* terminal disabled or node-pty built differently */
}

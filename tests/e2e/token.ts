import fs from 'node:fs';
import path from 'node:path';
import { E2E_SANDBOX_DIR, E2E_WEB_URL } from './sandbox.ts';

/**
 * The access token every spec authenticates with.
 *
 * By default Playwright starts an isolated server (see `sandbox.ts`) and writes
 * its token to the sandbox. That token wins over an inherited
 * `HERMIT_E2E_TOKEN`: a developer who exported one for the old workflow must
 * not silently authenticate against a different instance. With `HERMIT_URL`
 * set, `HERMIT_E2E_TOKEN` (or the old per-port file lookup) picks the token of
 * that instance.
 */
export function readToken(): string {
  if (!process.env.HERMIT_URL) {
    const sandbox = path.join(E2E_SANDBOX_DIR, 'token');
    if (fs.existsSync(sandbox)) return fs.readFileSync(sandbox, 'utf8').trim();
  }

  const fromEnv = process.env.HERMIT_E2E_TOKEN;
  if (fromEnv) return fromEnv.trim();

  const home = process.env.HOME || '';
  const dev = path.join(home, '.hermit-ai-dev', 'token');
  const packaged = path.join(home, '.hermit-ai', 'token');
  const isDevServer = (process.env.HERMIT_URL || E2E_WEB_URL).includes(':5173');

  for (const file of isDevServer ? [dev, packaged] : [packaged, dev]) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  }
  throw new Error('找不到 Hermit 访问令牌：请设置 HERMIT_E2E_TOKEN');
}

// `HERMIT_URL=http://127.0.0.1:5173/` is a normal thing to type; without this
// `display.ts` would build `http://127.0.0.1:5173//api/preferences`.
export const baseURL = (process.env.HERMIT_URL || E2E_WEB_URL).replace(/\/+$/, '');

export const token = readToken();

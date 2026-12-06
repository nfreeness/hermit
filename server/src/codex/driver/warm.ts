import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CapabilitiesPayload } from '../../agent/harness.js';
import { setCapabilities } from '../../agent/capabilities.js';
import { codexOpsConnection } from '../connection.js';
import { loadCodexCapabilities } from './capabilities.js';

/**
 * The runtime's model catalog without starting a turn.
 *
 * `model/list` answers on a fresh app-server with no thread, so the picker can
 * show models before any conversation exists. It borrows the shared operations
 * connection: a warm-up is not a reason to spawn another process, and repeated
 * warm-ups reuse the same initialized peer.
 */

type CodexCapabilityLoader = (cwd: string) => Promise<CapabilitiesPayload>;

/** The real loader: the shared operations connection, one model list. */
const loadCodexCapabilitiesOneShot: CodexCapabilityLoader = async (cwd) => {
  void cwd;
  const connection = codexOpsConnection();
  await connection.ensure();
  return await loadCodexCapabilities(connection);
};

const warmInflight = new Map<string, Promise<CapabilitiesPayload | null>>();

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Ask the runtime for its models and store them in the shared per-backend
 * cache. A missing directory or a failed process yields null, so one backend's
 * warm-up can never take down the capability endpoint or another backend.
 */
export function warmCodexCapabilities(
  cwd: string,
  load: CodexCapabilityLoader = loadCodexCapabilitiesOneShot,
): Promise<CapabilitiesPayload | null> {
  const key = normalizeCwd(cwd);
  try {
    if (!statSync(key).isDirectory()) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  const existing = warmInflight.get(key);
  if (existing) return existing;
  const task = (async () => {
    try {
      const payload = await load(key);
      setCapabilities(key, payload.models, payload.commands, payload.agents, 'codex');
      return payload;
    } catch {
      return null;
    }
  })().finally(() => {
    warmInflight.delete(key);
  });
  warmInflight.set(key, task);
  return task;
}

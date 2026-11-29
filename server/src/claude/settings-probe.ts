import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveSettings } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeSettingsScope } from '@hermit/protocol';

/**
 * Upper bound on resolver calls per diagnosis. Each call is a few milliseconds,
 * but a pathological file must not turn a page load into a thousand probes; past
 * the budget the caller just learns that the file is broken, not where.
 */
const PROBE_BUDGET = 60;

/** A stuck probe must not pin a settings page forever. */
const PROBE_TIMEOUT_MS = 30_000;

class ProbeBudgetExceeded extends Error {}

/**
 * Keys the CLI honors from every tier, used to tell "this file is broken" from
 * "this file has nothing the CLI reads".
 *
 * The resolver reports both the same way — an unlisted source — so the only way
 * to separate them is to add a key that is certainly valid and see whether the
 * tier comes back. A file that loads once such a key is present contains no
 * invalid key; its own keys are simply ignored at this tier (the managed-only
 * settings, or a shape the CLI discarded).
 */
const SENTINELS: [string, unknown][] = [
  ['theme', 'dark'],
  ['includeCoAuthoredBy', true],
  ['cleanupPeriodDays', 30],
  ['language', 'zh'],
];

function withSentinel(value: Record<string, unknown>): Record<string, unknown> | null {
  for (const [key, sentinel] of SENTINELS) {
    if (!(key in value)) return { ...value, [key]: sentinel };
  }
  return null;
}

/** A resolver call bound to one sandbox directory and tier. */
type Accepts = (candidate: Record<string, unknown>) => Promise<boolean>;

/**
 * The user tier has no cwd of its own, so it is located through
 * `CLAUDE_CONFIG_DIR`, which the resolver reads from `process.env` on every
 * call. That variable is process-global: mutating it on the server thread (as an
 * earlier version did) points every concurrent snapshot read, write and SDK
 * session at the throwaway directory. Worker threads get their own copy of the
 * environment, so the user tier is probed there.
 */
async function acceptsInProcess(root: string, scope: ClaudeSettingsScope): Promise<Accepts> {
  const dir = scope === 'user' ? root : path.join(root, '.claude');
  const name = scope === 'local' ? 'settings.local.json' : 'settings.json';
  if (scope !== 'user') mkdirSync(dir, { recursive: true });
  return async (candidate) => {
    writeFileSync(path.join(dir, name), JSON.stringify(candidate));
    const resolved = await resolveSettings({
      ...(scope === 'user' ? {} : { cwd: root }),
      settingSources: [scope],
    });
    return resolved.sources.some((source) => source.source === scope);
  };
}

/** `process.env` as a plain string map, with the sandbox as its config dir. */
function envFor(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.CLAUDE_CONFIG_DIR = root;
  return env;
}

/** The subset of `node:worker_threads`.Worker the probe channel needs. */
interface ProbeWorker {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: ProbeMessage) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): unknown;
}

interface ProbeMessage {
  type: string;
  id?: number;
  accepted?: boolean;
  error?: string;
}

interface PendingProbe {
  settle: (accepted: boolean) => void;
  bail: (error: Error) => void;
  guard: NodeJS.Timeout;
}

/**
 * Drives one probe worker: sends resolver questions, settles each answer by id.
 *
 * A worker-level failure must reject the question that was in flight too. By
 * then the returned promise is already resolved, so rejecting it is a no-op —
 * the caller would sit on that question until its own guard fires. Every
 * pending probe is settled here instead.
 */
export function probeChannel(
  worker: ProbeWorker,
  root: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ accepts: Accepts; dispose: () => void }> {
  return new Promise((resolve, reject) => {
    let nextId = 0;
    let ready = false;
    const pending = new Map<number, PendingProbe>();

    const failPending = (error: Error) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.guard);
        entry.bail(error);
        pending.delete(id);
      }
    };
    const dispose = (reason = '设置探针已关闭') => {
      clearTimeout(startupGuard);
      failPending(new Error(reason));
      void worker.terminate();
    };
    const startupGuard = setTimeout(() => fail(new Error('设置探针超时')), timeoutMs);
    function fail(error: Error) {
      dispose(error.message);
      reject(error);
    }

    worker.once('error', fail);
    worker.once('exit', (code) => {
      // An exit with probes still in flight is a crash even when the code is 0:
      // a deliberate dispose settles them before terminating the worker.
      if (pending.size > 0) fail(new Error(`设置探针意外退出（${code}）`));
    });
    worker.on('message', (message) => {
      if (message.type === 'ready') {
        if (ready) return;
        ready = true;
        clearTimeout(startupGuard);
        const accepts: Accepts = (candidate) => {
          nextId += 1;
          const id = nextId;
          return new Promise<boolean>((settle, bail) => {
            const guard = setTimeout(() => {
              pending.delete(id);
              bail(new Error('设置探针超时'));
            }, timeoutMs);
            pending.set(id, { settle, bail, guard });
            worker.postMessage({ type: 'test', id, value: candidate });
          });
        };
        resolve({ accepts, dispose });
        return;
      }
      if (message.type !== 'result' || message.id === undefined) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.guard);
      if (message.error) entry.bail(new Error(message.error));
      else entry.settle(message.accepted === true);
    });
    worker.postMessage({ type: 'init', root, scope: 'user' });
  });
}

function acceptsInWorker(root: string): Promise<{ accepts: Accepts; dispose: () => void }> {
  const worker = new Worker(new URL('./settings-probe.worker.mjs', import.meta.url), {
    env: envFor(root),
  });
  return probeChannel(worker, root);
}

/**
 * Narrows a rejected file down to dotted key paths.
 *
 * Every probe is rooted at the settings-file level — a nested object is only
 * meaningful to the resolver underneath its own parent key, so each candidate
 * is re-wrapped in the path that led to it. Keys are split in half rather than
 * scanned one by one, so a large settings file costs a handful of probes instead
 * of one per key; a half that fails on its own is descended into, and a file
 * that only fails as a whole is reported at its parent.
 *
 * `null` means the file could not be diagnosed at all: either the probe budget
 * ran out, or no single subtree is rejected by itself. It is deliberately
 * distinct from `[]`, which means "the CLI loads this file once a known-good
 * key is added" — a caller that treats the two the same would accept a file the
 * CLI actually drops.
 */
export async function narrowDown(value: Record<string, unknown>, accepts: Accepts): Promise<string[] | null> {
  let spent = 0;
  /** Set when the rejection cannot be attributed to one key path. */
  let localized = true;
  const run = async (candidate: Record<string, unknown>) => {
    spent += 1;
    if (spent > PROBE_BUDGET) throw new ProbeBudgetExceeded();
    return accepts(candidate);
  };

  /**
   * Whether this content makes the CLI drop the whole tier.
   *
   * A tier whose only content is keys the CLI ignores at this level (managed
   * settings written into a user file, a shape the CLI silently discards) is
   * absent from `sources` too, which looks identical to a rejection. Adding one
   * key the CLI certainly honors separates them: a rejected file stays rejected,
   * an ignored-only file loads.
   */
  const broken = async (candidate: Record<string, unknown>) => {
    if (await run(candidate)) return false;
    const probe = withSentinel(candidate);
    return probe === null ? true : !(await run(probe));
  };

  const rooted = (prefix: string[], node: Record<string, unknown>) => {
    let wrapped: Record<string, unknown> = node;
    for (let i = prefix.length - 1; i >= 0; i -= 1) wrapped = { [prefix[i]]: wrapped };
    return wrapped;
  };

  /** Called only when `rooted(prefix, node)` is already known to be rejected. */
  const diagnose = async (node: Record<string, unknown>, prefix: string[]): Promise<string[]> => {
    const keys = Object.keys(node);
    // An empty object carries no key to blame, so the path that led to it is
    // the answer. Joining an empty key would yield `claudeMd.`, which no field
    // can match.
    if (keys.length === 0) return prefix.length > 0 ? [prefix.join('.')] : [];
    if (keys.length === 1) {
      const key = keys[0];
      const child = node[key];
      const at = [...prefix, key];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        const nested = await diagnose(child as Record<string, unknown>, at);
        return nested.length > 0 ? nested : [at.join('.')];
      }
      return [at.join('.')];
    }
    const middle = Math.ceil(keys.length / 2);
    const halves = [keys.slice(0, middle), keys.slice(middle)];
    const found: string[] = [];
    let isolated = false;
    for (const half of halves) {
      const sub: Record<string, unknown> = {};
      for (const key of half) sub[key] = node[key];
      // A half that only fails because every key in it is ignored here is not
      // the guilty half; descending into it would report innocent keys.
      if (!(await broken(rooted(prefix, sub)))) continue;
      isolated = true;
      found.push(...(await diagnose(sub, prefix)));
    }
    // Neither half is rejected alone: the keys only fail together. Below the
    // top level the path that led here is the answer; at the top there is no
    // key to blame, so report the whole file as undiagnosed rather than
    // pretending it is fine.
    if (!isolated) {
      if (prefix.length > 0) return [prefix.join('.')];
      localized = false;
      return [];
    }
    return [...new Set(found)];
  };

  try {
    if (!(await broken(value))) return [];
    const found = await diagnose(value, []);
    return localized ? found : null;
  } catch (error) {
    if (error instanceof ProbeBudgetExceeded) return null;
    throw error;
  }
}

/**
 * Asks the CLI's resolver which keys make it drop a tier.
 *
 * The resolver never reports a reason: a file that fails validation is simply
 * absent from `sources`, exactly as if it did not exist. So the only way to
 * learn *what* is wrong is to test the file's own content in a sandbox — a temp
 * directory holding a copy of the file under the same name the CLI looks for —
 * and narrow it down by removing the parts that still load.
 *
 * This never writes to the real settings files, and it only runs for a tier
 * that is already broken, so the extra resolver calls cost nothing on the
 * normal path.
 */
export async function findInvalidKeys(
  scope: ClaudeSettingsScope,
  value: Record<string, unknown>,
): Promise<string[] | null> {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-settings-probe-'));
  try {
    if (scope === 'user') {
      const probe = await acceptsInWorker(root);
      try {
        return await narrowDown(value, probe.accepts);
      } finally {
        probe.dispose();
      }
    }
    return await narrowDown(value, await acceptsInProcess(root, scope));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

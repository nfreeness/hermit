import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentBackend,
  ExtensionToggleRequest,
  ExtensionsSnapshot,
  McpServerConfig,
  PluginInstall,
} from '@hermit/protocol';
import { api } from '../../api';
import { t } from '@lingui/core/macro';
import { errorMessage, mcpRemoveKey, mcpWriteKey, requestKey, uninstallKey, writableScope } from './shared';
import type { ToastNotify } from '../ui/Toast';
import { ExtensionSnapshotCache, extensionSnapshotKey, snapshotIsStale } from './snapshotCache';

interface Options {
  /** Runtime whose extension surface is shown. */
  backend: AgentBackend;
  /** Project the Codex scan resolves against; Claude's overview ignores it. */
  cwd: string | null;
  /** Bumped when another client writes Claude Code settings. */
  revision: number;
  /**
   * Path + name of every project in the sidebar. The overview's project groups
   * come from this list, so adding, hiding or renaming a project must refetch.
   */
  projectsKey: string;
  onToast: ToastNotify;
}

/** Re-read after the window comes back, at most this often. */
const FOREGROUND_REFRESH_THROTTLE_MS = 30_000;

/** Wait long enough for a stale scan's background refresh or retry to finish. */
const STALE_RECHECK_DELAY_MS = 6_000;
/** Bound the follow-up reads when stale rows never recover. */
const STALE_RECHECK_LIMIT = 2;

/** Pending key for the module-wide MCP reload; the shell's refresh reads it too. */
export const MCP_RELOAD_PENDING_KEY = 'mcp:reload';

/** Pending key for a manual rescan; the refresh button spins while it runs. */
export const SCAN_PENDING_KEY = 'scan';

/**
 * The window's scans outlive one mount of the page: leaving 扩展 and coming
 * back used to start from nothing, so the topbar lost its tabs and the body
 * its rows until the next read landed. A stale entry still paints while it is
 * revalidated, which is exactly what a revisit wants.
 */
const cache = new ExtensionSnapshotCache();

/**
 * The revision/project signature the cached scans were taken under. It lives
 * beside the cache, not in the hook: a change that lands while the page is
 * unmounted must still invalidate the scans when it comes back, so the
 * comparison cannot start from the current signature on every mount.
 */
let cacheInvalidationSignature: string | null = null;

/**
 * One owner for the extension snapshot and every write.
 *
 * The page is a fixed entry, so one scan returns global, built-in and every
 * project group for Claude; Codex answers for the selected project. Writes
 * still target one layer and one project; they go through a single queue
 * because a toggle reads a settings file, edits it and writes it back. Results
 * are pinned to the scan that requested them, so a slow response cannot paint
 * an older snapshot over a newer one.
 *
 * Scans are cached per `(backend, cwd)` in this window: switching back to a
 * view paints its last scan immediately and revalidates in the background.
 * Writes carry their fresh snapshot in the response, so they never need a
 * second scan.
 */
export function useExtensionsData({ backend, cwd, revision, projectsKey, onToast }: Options) {
  const [painted, setPainted] = useState<{ key: string; snapshot: ExtensionsSnapshot } | null>(null);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  /** Bumped after a successful write so lazy modules drop rows read before it. */
  const [writeRevision, setWriteRevision] = useState(0);

  const key = extensionSnapshotKey(backend);
  // Async handlers and mutation callbacks read the key the page is on when
  // they settle; a render always writes the current one, so a late answer
  // cannot be painted under another runtime or project.
  const currentKeyRef = useRef(key);
  currentKeyRef.current = key;

  const loadRef = useRef<(options?: { force?: boolean; module?: string; notifyFailure?: boolean }) => Promise<void>>(
    async () => {},
  );
  const toastRef = useRef(onToast);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const loadSeqRef = useRef(0);
  const lastForegroundRefreshRef = useRef(Date.now());
  const recheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recheckRef = useRef<{ key: string; attempts: number } | null>(null);

  const cancelRecheck = useCallback(() => {
    if (recheckTimerRef.current !== null) {
      clearTimeout(recheckTimerRef.current);
      recheckTimerRef.current = null;
    }
    recheckRef.current = null;
  }, []);

  useEffect(() => {
    toastRef.current = onToast;
  }, [onToast]);

  const load = useCallback(
    async (options?: { force?: boolean; module?: string; notifyFailure?: boolean }) => {
      const requestKey = extensionSnapshotKey(backend);
      const force = options?.force === true;
      const seq = ++loadSeqRef.current;
      if (force) cancelRecheck();
      setErrorState((current) => (current?.key === requestKey ? null : current));

      const cached = cache.get(requestKey);
      // A cached scan paints through the derived snapshot; a fresh one needs
      // no request, and a stale one is revalidated under the copy on screen.
      setLoading(cached === undefined);
      if (cached && !force && cache.isFresh(requestKey)) return;

      try {
        const next = await api.extensionsOverview(backend, cwd, { refresh: force, module: options?.module });
        if (seq !== loadSeqRef.current || currentKeyRef.current !== requestKey) return;
        const stale = snapshotIsStale(next);
        if (stale) cache.delete(requestKey);
        else cache.set(requestKey, next, Date.now());
        setPainted({ key: requestKey, snapshot: next });
        setErrorState(null);
        if (stale) {
          // The server answers a stale scan before its background refresh
          // lands, or after a failed scan whose retry can still recover. Read
          // once more after that scan can finish; the attempts are bounded.
          const attempts = recheckRef.current?.key === requestKey ? recheckRef.current.attempts + 1 : 1;
          if (recheckTimerRef.current !== null) clearTimeout(recheckTimerRef.current);
          recheckTimerRef.current = null;
          if (attempts <= STALE_RECHECK_LIMIT) {
            recheckRef.current = { key: requestKey, attempts };
            recheckTimerRef.current = setTimeout(() => {
              recheckTimerRef.current = null;
              if (currentKeyRef.current !== requestKey) return;
              void loadRef.current();
            }, STALE_RECHECK_DELAY_MS);
          }
        } else {
          cancelRecheck();
        }
      } catch (cause) {
        if (seq !== loadSeqRef.current || currentKeyRef.current !== requestKey) return;
        cancelRecheck();
        const message = errorMessage(cause, t`加载失败`);
        // A scan the user asked for reports its failure even when old rows
        // stay on screen; a background revalidation stays silent.
        if (options?.notifyFailure) {
          toastRef.current(errorMessage(cause, t`刷新失败`), { tone: 'error' });
        }
        // A request with nothing to show reports its failure; otherwise the
        // stale scan stays on screen until a later refresh succeeds.
        if (!cache.get(requestKey)) setErrorState({ key: requestKey, message });
      } finally {
        if (seq === loadSeqRef.current && currentKeyRef.current === requestKey) setLoading(false);
      }
    },
    [backend, cwd, cache, cancelRecheck],
  );

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => cancelRecheck, [cancelRecheck, key]);

  // A settings revision or a changed project list alters the packed overview:
  // no cached key can be trusted, so everything is dropped and refetched. The
  // last signature survives unmounts, so a change made elsewhere while the
  // page was closed is not mistaken for "nothing happened" on the way back.
  const invalidationSignature = `${revision}\u0000${projectsKey}`;

  useEffect(() => {
    const invalidated = cacheInvalidationSignature !== invalidationSignature;
    cacheInvalidationSignature = invalidationSignature;
    if (invalidated) cache.clear();
    void loadRef.current();
  }, [cache, invalidationSignature, load]);

  // A change made in the CLI or an editor while this window was away is read
  // when it comes back. Focus and visibility often fire as a pair, so the
  // throttle is claimed before the request starts. This is not a manual
  // refresh: it goes through the cache and TTL, never `refresh=1`.
  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastForegroundRefreshRef.current < FOREGROUND_REFRESH_THROTTLE_MS) return;
      lastForegroundRefreshRef.current = now;
      void loadRef.current();
    };
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, []);

  const enqueue = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(task, task);
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const markPending = useCallback((key: string, active: boolean) => {
    setPending((current) => {
      if (active) {
        if (current.has(key)) return current;
        const next = new Set(current);
        next.add(key);
        return next;
      }
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);

  const applyMutation = useCallback(
    (requestKey: string, next: ExtensionsSnapshot) => {
      // A write can move any packed view (the overview merges every project),
      // so drop the other keys instead of guessing which ones changed. The
      // key that asked keeps the response, ready for a switch back.
      cache.clear();
      cache.set(requestKey, next, Date.now());
      if (currentKeyRef.current !== requestKey) return;
      // A scan that started before this write would otherwise paint over the
      // fresh snapshot when it lands; the sequence bump drops it.
      loadSeqRef.current += 1;
      setLoading(false);
      setPainted({ key: requestKey, snapshot: next });
      setErrorState(null);
    },
    [cache],
  );

  const toggle = useCallback(
    async (request: ExtensionToggleRequest, projectPath: string | null) => {
      const isMcp = request.kind === 'mcp';
      // Claude's MCP switch is per project; Codex writes one machine-wide
      // user config, so its rows carry no project.
      if (isMcp && !projectPath && backend === 'claude-code') {
        toastRef.current(t`缺少项目`, { tone: 'error' });
        return;
      }

      // A project toggle normally writes the local layer. Removing an
      // existing override has to target the layer that supplied it, or the
      // lower tier would immediately win again and the switch would not move.
      const scopeToWrite =
        backend === 'codex' && isMcp
          ? 'user'
          : isMcp || (request.resetOverride && request.scope)
            ? request.scope
            : writableScope(projectPath);
      if (!scopeToWrite) {
        toastRef.current(t`缺少扩展范围`, { tone: 'error' });
        return;
      }

      const key = requestKey(request.kind, request.id, scopeToWrite, projectPath);
      const snapshotKey = extensionSnapshotKey(backend);
      markPending(key, true);
      try {
        const result = await enqueue(() =>
          api.toggleExtension({ ...request, backend, scope: scopeToWrite, cwd: projectPath }),
        );
        applyMutation(snapshotKey, result.snapshot);
        setWriteRevision((value) => value + 1);
        // A plugin switch changes which skills and MCP servers exist. The
        // server answers the plugin list without waiting for those sections,
        // so this window reads them again in the background.
        if (backend === 'codex' && request.kind === 'plugin') void loadRef.current({ force: true });
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`修改失败`), { tone: 'error' });
      } finally {
        markPending(key, false);
      }
    },
    [applyMutation, backend, cwd, enqueue, markPending],
  );

  const uninstall = useCallback(
    async (id: string, installScope: PluginInstall['installScope'], projectPath: string | null) => {
      const key = uninstallKey(id, installScope, projectPath);
      const snapshotKey = extensionSnapshotKey(backend);
      markPending(key, true);
      try {
        const result = await enqueue(() => api.uninstallExtension({ backend, id, installScope, cwd: projectPath }));
        applyMutation(snapshotKey, result.snapshot);
        setWriteRevision((value) => value + 1);
        toastRef.current(t`已卸载`);
        return true;
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`卸载失败`), { tone: 'error' });
        return false;
      } finally {
        markPending(key, false);
      }
    },
    [applyMutation, backend, cwd, enqueue, markPending],
  );

  const writeMcp = useCallback(
    async (name: string, config: McpServerConfig) => {
      const snapshotKey = extensionSnapshotKey(backend);
      markPending(mcpWriteKey(name), true);
      try {
        const result = await enqueue(() => api.writeMcpServer({ backend, name, config, cwd: null }));
        applyMutation(snapshotKey, result.snapshot);
        setWriteRevision((value) => value + 1);
        toastRef.current(t`已保存`);
        return true;
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`保存失败`), { tone: 'error' });
        return false;
      } finally {
        markPending(mcpWriteKey(name), false);
      }
    },
    [applyMutation, backend, enqueue, markPending],
  );

  const removeMcp = useCallback(
    async (name: string) => {
      const snapshotKey = extensionSnapshotKey(backend);
      markPending(mcpRemoveKey(name), true);
      try {
        const result = await enqueue(() => api.removeMcpServer({ backend, name, cwd: null }));
        applyMutation(snapshotKey, result.snapshot);
        setWriteRevision((value) => value + 1);
        toastRef.current(t`已卸载`);
        return true;
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`卸载失败`), { tone: 'error' });
        return false;
      } finally {
        markPending(mcpRemoveKey(name), false);
      }
    },
    [applyMutation, backend, enqueue, markPending],
  );

  const reloadMcp = useCallback(async () => {
    const snapshotKey = extensionSnapshotKey(backend);
    markPending(MCP_RELOAD_PENDING_KEY, true);
    try {
      const result = await enqueue(() => api.reloadExtensions({ backend, cwd }));
      applyMutation(snapshotKey, result.snapshot);
      setWriteRevision((value) => value + 1);
      toastRef.current(t`已重新加载 MCP 配置`);
    } catch (cause) {
      toastRef.current(errorMessage(cause, t`重新加载失败`), { tone: 'error' });
    } finally {
      markPending(MCP_RELOAD_PENDING_KEY, false);
    }
  }, [applyMutation, backend, cwd, enqueue, markPending]);

  // A manual rescan owns the refresh button: it is disabled and spins until
  // the answer lands, and a failure surfaces as a toast because the stale rows
  // stay on screen and would otherwise hide it.
  const refresh = useCallback(
    (module?: string) => {
      markPending(SCAN_PENDING_KEY, true);
      return loadRef
        .current({ force: true, module, notifyFailure: true })
        .finally(() => markPending(SCAN_PENDING_KEY, false));
    },
    [markPending],
  );

  const cached = cache.get(key);
  // Fall back to the last painted scan when the cache was just cleared: the
  // page keeps its content while the forced refresh runs.
  const shown = cached ?? (painted?.key === key ? painted : null);

  return {
    snapshot: shown?.snapshot ?? null,
    loading,
    error: errorState?.key === key ? errorState.message : null,
    pending,
    writeRevision,
    refresh,
    toggle,
    uninstall,
    writeMcp,
    removeMcp,
    reloadMcp,
  };
}

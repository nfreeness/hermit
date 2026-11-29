import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClaudeExtensionsOverview, ExtensionToggleRequest, PluginInstall } from '@hermit/protocol';
import { api } from '../../api';
import { t } from '@lingui/core/macro';
import { errorMessage, requestKey, uninstallKey, writableScope } from './shared';

interface Options {
  /** Bumped when another client writes Claude Code settings. */
  revision: number;
  /**
   * Path + name of every project in the sidebar. The overview's project groups
   * come from this list, so adding, hiding or renaming a project must refetch.
   */
  projectsKey: string;
  onToast: (message: string) => void;
}

/** Re-read after the window comes back, at most this often. */
const FOREGROUND_REFRESH_THROTTLE_MS = 30_000;

/**
 * One owner for the extension overview and every write.
 *
 * The page is a fixed entry, so one scan returns global, built-in and every
 * project group. Writes still target one layer and one project; they go through
 * a single queue because a toggle reads a settings file, edits it and writes it
 * back. Results are pinned to the scan that requested them, so a slow response
 * cannot paint an older snapshot over a newer one.
 */
export function useExtensionsData({ revision, projectsKey, onToast }: Options) {
  const [overview, setOverview] = useState<ClaudeExtensionsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());

  const loadRef = useRef<() => Promise<void>>(async () => {});
  const toastRef = useRef(onToast);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const loadSeqRef = useRef(0);
  const lastForegroundRefreshRef = useRef(Date.now());

  useEffect(() => {
    toastRef.current = onToast;
  }, [onToast]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.extensionsOverview();
      if (seq !== loadSeqRef.current) return;
      setOverview(next);
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      setError(errorMessage(cause, t`加载失败`));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    void load();
  }, [load, revision, projectsKey]);

  // A change made in the CLI or an editor while this window was away is read
  // when it comes back. Focus and visibility often fire as a pair, so the
  // throttle is claimed before the request starts.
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

  const toggle = useCallback(
    async (request: ExtensionToggleRequest, cwd: string | null) => {
      const isMcp = request.kind === 'mcp';
      if (isMcp && !cwd) {
        toastRef.current(t`缺少项目`);
        return;
      }

      // A project toggle normally writes the local layer. Removing an
      // existing override has to target the layer that supplied it, or the
      // lower tier would immediately win again and the switch would not move.
      const scopeToWrite = isMcp || (request.resetOverride && request.scope) ? request.scope : writableScope(cwd);
      if (!scopeToWrite) {
        toastRef.current(t`缺少扩展范围`);
        return;
      }

      const key = requestKey(request.kind, request.id, scopeToWrite, cwd);
      markPending(key, true);
      try {
        await enqueue(() => api.toggleExtension({ ...request, scope: scopeToWrite, cwd }));
        await loadRef.current();
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`修改失败`));
      } finally {
        markPending(key, false);
      }
    },
    [enqueue, markPending],
  );

  const uninstall = useCallback(
    async (id: string, installScope: PluginInstall['installScope'], cwd: string | null) => {
      const key = uninstallKey(id, installScope, cwd);
      markPending(key, true);
      try {
        await enqueue(() => api.uninstallExtension({ id, installScope, cwd }));
        await loadRef.current();
        toastRef.current(t`已卸载`);
        return true;
      } catch (cause) {
        toastRef.current(errorMessage(cause, t`卸载失败`));
        return false;
      } finally {
        markPending(key, false);
      }
    },
    [enqueue, markPending],
  );

  return {
    overview,
    loading,
    error,
    pending,
    refresh: load,
    toggle,
    uninstall,
  };
}

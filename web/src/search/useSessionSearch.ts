import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSearchResponse } from '@hermit/protocol';
import { MAX_SEARCH_PAGE_SIZE } from '@hermit/protocol/search';
import { api } from '../api';

const PAGE_SIZE = 20;

interface SessionSearchState {
  result: SessionSearchResponse | null;
  loading: boolean;
  error: boolean;
  /** A "显示更多" page is in flight. */
  loadingMore: boolean;
  loadMore: () => void;
}

/**
 * Debounced conversation search. A response for an older query is discarded
 * by the effect cleanup's abort, so a fast typist never sees results from a
 * prefix they have already moved past.
 *
 * The server pages by offset; `loadMore` appends the next page behind the
 * palette's "显示更多" row. The first page is always re-requested when the
 * query changes, so a stale page can never extend a newer query.
 */
export function useSessionSearch(query: string, enabled: boolean): SessionSearchState {
  const [result, setResult] = useState<SessionSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const moreController = useRef<AbortController | null>(null);
  const moreInFlight = useRef(false);
  /** Rows the server has returned for this query, including ones deduped out
   *  of the view. The next page starts after them, not after the row count. */
  const offsetRef = useRef(0);
  /** The query `offsetRef` belongs to; a retry keeps the loaded depth. */
  const lastQueryRef = useRef('');

  useEffect(() => {
    const trimmed = query.trim();
    if (!enabled || !trimmed) {
      moreController.current?.abort();
      moreInFlight.current = false;
      offsetRef.current = 0;
      lastQueryRef.current = '';
      setResult(null);
      setLoading(false);
      setError(false);
      setLoadingMore(false);
      return;
    }

    const controller = new AbortController();
    let debounceTimer: number | undefined;
    let retryTimer: number | undefined;

    // A refresh retry re-reads the rows already on screen. Past the server's
    // request cap that would truncate the list, so leave a deeply paged list
    // alone instead of collapsing it.
    const sameQuery = lastQueryRef.current === trimmed;
    if (sameQuery && retry > 0 && offsetRef.current > MAX_SEARCH_PAGE_SIZE) {
      setLoading(false);
      return;
    }

    // A page requested for the previous query must not land on this one.
    moreController.current?.abort();
    moreInFlight.current = false;
    if (lastQueryRef.current !== trimmed) {
      lastQueryRef.current = trimmed;
      offsetRef.current = 0;
    }
    setLoadingMore(false);
    setResult((previous) => (previous?.query === trimmed ? previous : null));
    setLoading(true);
    setError(false);

    debounceTimer = window.setTimeout(async () => {
      try {
        const next = await api.searchSessions(trimmed, {
          // A retry after an index refresh re-reads what is already on screen,
          // so pages the reader loaded stay loaded instead of collapsing back
          // to the first one.
          limit: Math.max(PAGE_SIZE, Math.min(offsetRef.current, MAX_SEARCH_PAGE_SIZE)),
          // A poll must not start another TTL refresh, or a build slower than
          // the poll interval would keep restarting itself.
          refresh: !sameQuery || retry === 0,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        offsetRef.current = next.groups.length;
        setResult(next);
        setLoading(false);
        setError(false);
        // The persisted cache answers before a live pass catches up, and a
        // TTL refresh can change the ranking after the first page. Keep asking
        // until both passes are done, then stop. Incremental `pending` work is
        // deliberately not a reason to poll: it settles on its own and a
        // steady stream of writes would otherwise spin this loop forever.
        if (!next.index.ready || next.index.building || next.index.textBuilding) {
          retryTimer = window.setTimeout(() => {
            if (!controller.signal.aborted) setRetry((value) => value + 1);
          }, 1000);
        }
      } catch {
        if (controller.signal.aborted) return;
        setResult(null);
        setLoading(false);
        setError(true);
      }
    }, 200);

    return () => {
      controller.abort();
      if (debounceTimer) window.clearTimeout(debounceTimer);
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [query, enabled, retry]);

  useEffect(
    () => () => {
      moreController.current?.abort();
    },
    [],
  );

  const loadMore = useCallback(() => {
    const current = result;
    if (!current || !current.truncated || loading || moreInFlight.current) return;
    const controller = new AbortController();
    moreController.current = controller;
    moreInFlight.current = true;
    setLoadingMore(true);
    void api
      .searchSessions(current.query, {
        limit: PAGE_SIZE,
        offset: offsetRef.current,
        signal: controller.signal,
      })
      .then((page) => {
        if (controller.signal.aborted) return;
        offsetRef.current += page.groups.length;
        setResult((previous) => {
          if (!previous || previous.query !== page.query) return previous;
          // A transcript can change between pages, shifting the ranked list.
          // Drop a row that slid into the next page rather than render it
          // twice (React would also warn about the duplicate key).
          const seen = new Set(previous.groups.map((group) => group.session.id));
          return {
            ...page,
            groups: [...previous.groups, ...page.groups.filter((group) => !seen.has(group.session.id))],
          };
        });
      })
      .catch(() => {
        /* Keep the current page; the button stays available for a retry. */
      })
      .finally(() => {
        moreInFlight.current = false;
        if (!controller.signal.aborted) setLoadingMore(false);
      });
  }, [result, loading]);

  return { result, loading, error, loadingMore, loadMore };
}

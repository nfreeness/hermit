import type { SessionDetail } from '@hermit/protocol';

export interface CachedTranscript {
  detail: SessionDetail;
  etag: string | null;
  /** Only the newest chunk: a screenful, not the whole conversation. */
  partial: boolean;
}

interface CachedTranscriptSource {
  tail: (id: string) => Promise<CachedTranscript | null>;
  full: (id: string) => Promise<CachedTranscript | null>;
}

export interface CachePaint {
  detail: SessionDetail;
  /**
   * Null while the painted copy is partial: the ETag describes the whole
   * transcript, so it may only be reused once everything is on screen.
   */
  etag: string | null;
  partial: boolean;
}

/**
 * Paints a cached transcript newest-chunk-first, then the rest of it.
 *
 * `isStale` is re-checked after every await. A request that started before
 * this paint can land in between, and painting the cache over it would show
 * older data as current. Returns without painting when that happens.
 */
export async function paintCachedTranscript(
  id: string,
  source: CachedTranscriptSource,
  isStale: () => boolean,
  paint: (paint: CachePaint) => void,
  /**
   * Called only when a cached copy exists, right before it is painted. A cold
   * device may still be receiving the fold level from the server; painting
   * first would show `standard` and then jump to `detailed`.
   */
  waitReady?: () => Promise<void>,
): Promise<void> {
  const tail = await source.tail(id);
  if (isStale()) return;
  if (tail) {
    if (waitReady) {
      await waitReady();
      if (isStale()) return;
    }
    paint({
      detail: tail.detail,
      etag: tail.partial ? null : tail.etag,
      partial: tail.partial,
    });
  }
  if (!tail?.partial) return;
  const full = await source.full(id);
  if (isStale()) return;
  if (full) paint({ detail: full.detail, etag: full.etag, partial: false });
}

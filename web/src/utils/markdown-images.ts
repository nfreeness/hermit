import type { FileContent } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { ApiError, UnauthorizedError } from '../api';
import { errorText } from '../i18n/server-errors';
import { serverAssetUrl } from '../serverBase';
import { parseFileLink } from './file-links';
import { WeightedCache } from './weightedCache';

/** How long a resolved image URL is trusted when a component mounts again. */
export const IMAGE_SUCCESS_TTL_MS = 60_000;
/** How long a failed lookup is trusted before another mount asks again. */
export const IMAGE_FAILURE_TTL_MS = 10_000;
/** Backoff while a mounted placeholder waits for a file to appear. */
export const IMAGE_RETRY_DELAYS_MS = [3_000, 10_000, 30_000] as const;

const IMAGE_CACHE_ENTRIES = 256;

/** Why a local markdown image could not be shown. Holds facts, not translated text. */
export type ImageFailure =
  | { kind: 'not_image' | 'too_large' | 'request_failed' | 'unauthorized' }
  | { kind: 'api'; code?: string; fallback: string; status: number };

/** Failures that never reached the store: no project, or the bytes failed to decode. */
export type ImageDisplayFailure = ImageFailure | { kind: 'no_cwd' } | { kind: 'load_failed' };

/** What a local image renders right now. */
export type ImageDisplayState =
  | { status: 'no-provider' }
  | { status: 'no_cwd' }
  | { status: 'loading' }
  | { status: 'ready'; url: string; name: string }
  | { status: 'failed'; failure: ImageDisplayFailure };

export type ImageResult = { status: 'ready'; url: string; name: string } | { status: 'failed'; failure: ImageFailure };

export type CachedImage =
  | { status: 'ready'; url: string; name: string; fresh: boolean }
  | { status: 'failed'; failure: ImageFailure; fresh: boolean };

type ImageEntry =
  | { status: 'ready'; url: string; name: string; fetchedAt: number }
  | { status: 'failed'; failure: ImageFailure; failedAt: number };

export type MarkdownImageSource =
  | { kind: 'local'; path: string }
  | { kind: 'external'; url: string }
  | { kind: 'none' };

/**
 * A markdown destination that names a local file, kept as written so the
 * custom renderer can classify it. The same lexical rules as prose file links
 * apply (`file://`, Windows drives, percent-encoding, `~/`, bare words).
 */
export function localDestination(url: string): string | null {
  if (parseFileLink(url)) return url;
  try {
    const decoded = decodeURIComponent(url);
    return parseFileLink(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Classify an image destination before it reaches the browser. */
export function classifyMarkdownImage(src: string | undefined): MarkdownImageSource {
  const value = src?.trim() ?? '';
  if (!value) return { kind: 'none' };
  if (/^https?:\/\//i.test(value) || value.startsWith('//')) return { kind: 'external', url: value };
  const parsed = parseFileLink(value);
  return parsed ? { kind: 'local', path: parsed.path } : { kind: 'none' };
}

/** Map a `/files/read` response to the store's result shape. */
export function mapFileContent(file: FileContent): ImageResult {
  if (file.kind !== 'image') return { status: 'failed', failure: { kind: 'not_image' } };
  if (!file.url) return { status: 'failed', failure: { kind: 'too_large' } };
  return { status: 'ready', url: file.url, name: file.name };
}

/** Map a failed `/files/read` call, keeping only what the renderer needs. */
export function classifyReadError(error: unknown): ImageFailure {
  if (error instanceof UnauthorizedError) return { kind: 'unauthorized' };
  if (error instanceof ApiError) {
    const code = typeof error.body?.code === 'string' ? error.body.code : undefined;
    const fallback = typeof error.body?.error === 'string' ? error.body.error : '';
    return { kind: 'api', ...(code ? { code } : {}), fallback, status: error.status };
  }
  return { kind: 'request_failed' };
}

/** Ready image URLs come from the server and resolve against the server base. */
export function resolveImageDisplayState(state: ImageDisplayState): ImageDisplayState {
  return state.status === 'ready' ? { status: 'ready', url: serverAssetUrl(state.url), name: state.name } : state;
}

/** A ready image is click-to-enlarge only outside links and with a handler. */
export function shouldWrapImageButton({
  state,
  inLink,
  hasOpener,
}: {
  state: ImageDisplayState['status'];
  inLink: boolean;
  hasOpener: boolean;
}): boolean {
  return state === 'ready' && !inLink && hasOpener;
}

/** Failed images offer a manual retry unless the state is terminal or inside a link. */
export function shouldShowRetryButton({ state, inLink }: { state: ImageDisplayState; inLink: boolean }): boolean {
  if (inLink || state.status !== 'failed') return false;
  const kind = state.failure.kind;
  return kind !== 'no_cwd' && kind !== 'unauthorized';
}

/** Whether a failure is worth retrying on a backoff while the row stays mounted. */
export function isAutoRetryFailure(failure: ImageDisplayFailure): boolean {
  if (failure.kind === 'api') {
    if (failure.code === 'file_missing' || failure.code === 'file_search_busy') return true;
    return failure.status >= 500;
  }
  return failure.kind === 'not_image' || failure.kind === 'request_failed';
}

/** What becoming visible again should do for the current state. */
export function visibleRefreshAction(state: ImageDisplayState): 'revalidate' | 'retry' | 'none' {
  if (state.status === 'ready') return 'revalidate';
  if (state.status === 'failed' && isAutoRetryFailure(state.failure)) return 'retry';
  return 'none';
}

/** Delay before the next automatic retry, or null once the budget is spent. */
export function nextRetryDelay(attempt: number): number | null {
  return IMAGE_RETRY_DELAYS_MS[attempt] ?? null;
}

export interface MarkdownImageStore {
  peek(cwd: string, path: string): CachedImage | undefined;
  load(cwd: string, path: string, options?: { force?: boolean }): Promise<ImageResult>;
  invalidate(cwd: string, path: string): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
  getEpoch(): number;
}

/**
 * Bounded cache and in-flight table for resolved image preview URLs. Entries
 * are keyed by project and lexical path; a token change clears everything and
 * advances the epoch so results that were already in flight are dropped.
 */
export function createMarkdownImageStore({
  read,
  now = () => Date.now(),
}: {
  read: (cwd: string, path: string) => Promise<FileContent>;
  now?: () => number;
}): MarkdownImageStore {
  const cache = new WeightedCache<ImageEntry>({ entries: IMAGE_CACHE_ENTRIES, weight: IMAGE_CACHE_ENTRIES });
  const inFlight = new Map<string, Promise<ImageResult>>();
  const listeners = new Set<() => void>();
  let epoch = 0;

  const keyFor = (cwd: string, path: string) => `${cwd}\u0000${path}`;
  const toResult = (entry: ImageEntry): ImageResult =>
    entry.status === 'ready'
      ? { status: 'ready', url: entry.url, name: entry.name }
      : { status: 'failed', failure: entry.failure };
  const isFresh = (entry: ImageEntry) =>
    entry.status === 'ready'
      ? now() - entry.fetchedAt < IMAGE_SUCCESS_TTL_MS
      : now() - entry.failedAt < IMAGE_FAILURE_TTL_MS;

  function peek(cwd: string, path: string): CachedImage | undefined {
    const entry = cache.peek(keyFor(cwd, path));
    if (!entry) return undefined;
    const result = toResult(entry);
    const fresh = isFresh(entry);
    return result.status === 'ready'
      ? { status: 'ready', url: result.url, name: result.name, fresh }
      : { status: 'failed', failure: result.failure, fresh };
  }

  function load(cwd: string, path: string, options: { force?: boolean } = {}): Promise<ImageResult> {
    const key = keyFor(cwd, path);
    if (!options.force) {
      const entry = cache.get(key);
      if (entry && isFresh(entry)) return Promise.resolve(toResult(entry));
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
    const startedEpoch = epoch;
    const promise = (async (): Promise<ImageResult> => {
      let entry: ImageEntry;
      try {
        const file = await read(cwd, path);
        const at = now();
        const result = mapFileContent(file);
        entry =
          result.status === 'ready'
            ? { status: 'ready', url: result.url, name: result.name, fetchedAt: at }
            : { status: 'failed', failure: result.failure, failedAt: at };
      } catch (error) {
        entry = { status: 'failed', failure: classifyReadError(error), failedAt: now() };
      }
      if (startedEpoch === epoch) cache.set(key, entry, 1);
      return toResult(entry);
    })();
    inFlight.set(key, promise);
    // Only remove our own slot: after clear() a newer request for the same key
    // may already own it.
    void promise.finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    return promise;
  }

  function invalidate(cwd: string, path: string): void {
    cache.delete(keyFor(cwd, path));
  }

  function clear(): void {
    epoch += 1;
    cache.clear();
    inFlight.clear();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One subscriber must not keep the token reset from finishing.
      }
    }
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    peek,
    load,
    invalidate,
    clear,
    subscribe,
    getEpoch: () => epoch,
  };
}

/** Drop cached image URLs whenever the token is replaced or rotated. */
export function attachTokenReset(
  store: Pick<MarkdownImageStore, 'clear'>,
  subscribeTokenChange: (listener: () => void) => (() => void) | undefined,
): (() => void) | undefined {
  return subscribeTokenChange(() => store.clear());
}

function failureText(failure: ImageDisplayFailure): string {
  switch (failure.kind) {
    case 'api':
      return errorText(failure.code, failure.fallback || t`加载失败`);
    case 'unauthorized':
      return errorText('unauthorized', '');
    case 'not_image':
      return t`图片无法显示`;
    case 'too_large':
      return t`文件过大，无法预览`;
    case 'request_failed':
    case 'load_failed':
      return t`加载失败`;
    case 'no_cwd':
      return t`先选择一个项目`;
  }
}

/** The human-readable reason for a placeholder; evaluated with the current locale. */
export function imageReason(state: ImageDisplayState): string {
  switch (state.status) {
    case 'loading':
      return t`加载中…`;
    case 'no-provider':
      return t`此处不显示本地图片`;
    case 'no_cwd':
      return t`先选择一个项目`;
    case 'ready':
      return '';
    case 'failed':
      return failureText(state.failure);
  }
}

/** The accessible name for a placeholder, carrying the alt text when there is one. */
export function imageAriaLabel(alt: string | undefined, reason: string): string {
  const altLabel = alt?.trim() ?? '';
  return altLabel ? t`${altLabel}：${reason}` : reason;
}

export interface ImageStateDescription {
  /** Visible label beside the icon (the alt text or file name). */
  primary: string;
  reason: string;
  ariaLabel: string;
}

/** Describe a placeholder in the current language; never cached in the store. */
export function describeImageState({
  state,
  alt,
  name,
}: {
  state: ImageDisplayState;
  alt?: string;
  name?: string;
}): ImageStateDescription {
  const reason = imageReason(state);
  const altLabel = alt?.trim() ?? '';
  if (state.status === 'loading') {
    return { primary: '', reason, ariaLabel: imageAriaLabel(alt, reason) };
  }
  if (state.status === 'ready') {
    return { primary: '', reason: '', ariaLabel: altLabel || name || '' };
  }
  return {
    primary: altLabel || name || '',
    reason,
    ariaLabel: imageAriaLabel(alt, reason),
  };
}

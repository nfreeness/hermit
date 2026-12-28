import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { api, onTokenChange } from '../api';
import type { GalleryItem } from '../utils/image-gallery';
import {
  attachTokenReset,
  classifyMarkdownImage,
  createMarkdownImageStore,
  describeImageState,
  imageAriaLabel,
  isAutoRetryFailure,
  nextRetryDelay,
  resolveImageDisplayState,
  shouldShowRetryButton,
  shouldWrapImageButton,
  visibleRefreshAction,
  type ImageDisplayFailure,
  type ImageDisplayState,
  type ImageResult,
} from '../utils/markdown-images';
import { ImageIcon } from './Icons';
import { Button } from './ui/Button';
import { Tip } from './ui/Tooltip';

/** Open the lightbox with a gallery snapshot, starting at `index`. */
export type ImageGalleryHandler = (items: GalleryItem[], index: number, opener?: HTMLElement) => void;

/**
 * True while an image sits inside a rendered link. A link cannot contain a
 * button, and the click already belongs to the link; the image drops its
 * lightbox wrapper and placeholder retry control.
 */
export const MarkdownLinkContext = createContext(false);

/** `undefined` is "no provider / no image capability"; `null` is a provider with no project. */
export const MarkdownImageCwdContext = createContext<string | null | undefined>(undefined);

export const MarkdownImageOpenContext = createContext<ImageGalleryHandler | undefined>(undefined);

const markdownImageStore = createMarkdownImageStore({
  read: (cwd, path) => api.readFile(cwd, path),
});
attachTokenReset(markdownImageStore, (listener) => {
  onTokenChange(listener);
  return undefined;
});

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** Markdown's optional image title is shown through the shared tooltip, not the native title attribute. */
function withMarkdownTitle(node: ReactElement, title: string | undefined): ReactElement {
  if (!title) return node;
  return (
    <Tip text={title} side="top" wide>
      {node}
    </Tip>
  );
}

/**
 * Collect every viewable image of the same rendered Markdown block in
 * document order. Only conversation-ready thumbnails carry the open button,
 * so placeholders and link-wrapped images are naturally excluded; the snapshot
 * is fixed at click time and passes the clicked button as the focus opener.
 */
function openGalleryFrom(button: HTMLElement, open: ImageGalleryHandler) {
  const root = button.closest('.markdown');
  const buttons = root
    ? [...root.querySelectorAll<HTMLElement>('.md-image-open')].filter((el) => el.closest('.markdown') === root)
    : [button];
  let clicked = 0;
  const items: GalleryItem[] = [];
  for (const el of buttons) {
    const url = el.dataset.imageUrl;
    if (!url) continue;
    if (el === button) clicked = items.length;
    items.push({ url, name: el.dataset.imageName || undefined });
  }
  open(
    items.length > 0 ? items : [{ url: button.dataset.imageUrl ?? '', name: button.dataset.imageName }],
    clicked,
    button,
  );
}

function ImageOpenButton({
  url,
  name,
  alt,
  onOpen,
  children,
}: {
  url: string;
  name?: string;
  alt?: string;
  onOpen: ImageGalleryHandler;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="md-image-open"
      data-image-url={url}
      data-image-name={name}
      aria-label={imageAriaLabel(alt, t`放大图片`)}
      onClick={(event) => openGalleryFrom(event.currentTarget, onOpen)}
    >
      {children}
    </button>
  );
}

type LocalState =
  | { status: 'loading' }
  | { status: 'ready'; url: string; name: string }
  | { status: 'failed'; failure: ImageDisplayFailure };

interface LocalStateBox {
  epoch: number;
  value: LocalState;
}

function initialLocalState(cwd: string | null, path: string): LocalState {
  if (!cwd) return { status: 'loading' };
  const cached = markdownImageStore.peek(cwd, path);
  if (!cached) return { status: 'loading' };
  return cached.status === 'ready'
    ? { status: 'ready', url: cached.url, name: cached.name }
    : { status: 'failed', failure: cached.failure };
}

function LocalMarkdownImage({
  cwd,
  path,
  alt,
  title,
}: {
  cwd: string | null | undefined;
  path: string;
  alt?: string;
  title?: string;
}) {
  const inLink = useContext(MarkdownLinkContext);
  const onOpenImages = useContext(MarkdownImageOpenContext);
  const validCwd = typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
  const epoch = useSyncExternalStore(
    markdownImageStore.subscribe,
    markdownImageStore.getEpoch,
    markdownImageStore.getEpoch,
  );

  const [box, setBox] = useState<LocalStateBox>(() => ({
    epoch,
    value: initialLocalState(validCwd, path),
  }));
  // A token reset (epoch bump) invalidates whatever this instance was showing,
  // even before the effect below starts the fresh load.
  const state: LocalState = box.epoch === epoch ? box.value : { status: 'loading' };
  const stateRef = useRef(state);
  stateRef.current = state;
  const urlRef = useRef<string | null>(state.status === 'ready' ? state.url : null);
  const autoRetryRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const imgErrorsRef = useRef(0);
  const runRef = useRef(0);
  const [imgNonce, setImgNonce] = useState(0);

  function clearTimer() {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }

  function applyValue(value: LocalState) {
    urlRef.current = value.status === 'ready' ? value.url : null;
    setBox({ epoch: markdownImageStore.getEpoch(), value });
  }

  function applyReady(url: string, name: string) {
    if (urlRef.current !== url) {
      imgErrorsRef.current = 0;
      setImgNonce(0);
    }
    applyValue({ status: 'ready', url, name });
  }

  function applyFailed(failure: ImageDisplayFailure) {
    applyValue({ status: 'failed', failure });
  }

  function armRetry() {
    const delay = nextRetryDelay(autoRetryRef.current);
    if (delay === null) return;
    autoRetryRef.current += 1;
    clearTimer();
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      load(true, { autoRetry: true });
    }, delay);
  }

  function load(force: boolean, options: { autoRetry: boolean }) {
    if (!validCwd) return;
    const run = ++runRef.current;
    const startEpoch = markdownImageStore.getEpoch();
    void markdownImageStore.load(validCwd, path, { force }).then((result: ImageResult) => {
      if (runRef.current !== run) return;
      if (markdownImageStore.getEpoch() !== startEpoch) return;
      if (result.status === 'ready') {
        autoRetryRef.current = 0;
        clearTimer();
        applyReady(result.url, result.name);
        return;
      }
      applyFailed(result.failure);
      if (options.autoRetry && isAutoRetryFailure(result.failure)) armRetry();
    });
  }

  function retry() {
    if (!validCwd) return;
    clearTimer();
    autoRetryRef.current = 0;
    imgErrorsRef.current = 0;
    setImgNonce(0);
    applyValue({ status: 'loading' });
    load(true, { autoRetry: true });
  }

  function handleLoad() {
    imgErrorsRef.current = 0;
  }

  function handleError() {
    if (!validCwd) return;
    if (imgErrorsRef.current >= 1) {
      // The forced metadata check either kept the same URL (a transient load
      // failure) or was the second failure in this round: stop and let the
      // next mount read metadata again.
      imgErrorsRef.current = 2;
      clearTimer();
      markdownImageStore.invalidate(validCwd, path);
      applyFailed({ kind: 'load_failed' });
      return;
    }
    imgErrorsRef.current = 1;
    const previousUrl = urlRef.current;
    const run = ++runRef.current;
    const startEpoch = markdownImageStore.getEpoch();
    void markdownImageStore.load(validCwd, path, { force: true }).then((result: ImageResult) => {
      if (runRef.current !== run) return;
      if (markdownImageStore.getEpoch() !== startEpoch) return;
      if (result.status === 'ready') {
        autoRetryRef.current = 0;
        clearTimer();
        if (previousUrl === result.url) {
          // Same signed URL: a transient byte failure. Remount the <img> to try
          // it once more without resetting the retry counter.
          urlRef.current = result.url;
          setImgNonce((value) => value + 1);
          applyValue({ status: 'ready', url: result.url, name: result.name });
        } else {
          // A new file version produced a new signature: a fresh round.
          imgErrorsRef.current = 0;
          setImgNonce(0);
          applyValue({ status: 'ready', url: result.url, name: result.name });
        }
        return;
      }
      applyFailed(result.failure);
    });
  }

  useEffect(() => {
    if (!validCwd) return;
    clearTimer();
    autoRetryRef.current = 0;
    imgErrorsRef.current = 0;
    const cached = markdownImageStore.peek(validCwd, path);
    if (cached?.status === 'ready') {
      applyValue({ status: 'ready', url: cached.url, name: cached.name });
      if (!cached.fresh) load(true, { autoRetry: false });
    } else if (cached?.status === 'failed') {
      applyValue({ status: 'failed', failure: cached.failure });
      if (!cached.fresh) load(true, { autoRetry: true });
    } else {
      applyValue({ status: 'loading' });
      load(false, { autoRetry: true });
    }
    return () => {
      runRef.current += 1;
      clearTimer();
    };
  }, [validCwd, path, epoch]);

  useEffect(() => {
    if (!validCwd) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const current = stateRef.current;
      if (current.status === 'loading') return;
      if (current.status === 'ready') {
        load(true, { autoRetry: false });
        return;
      }
      if (visibleRefreshAction({ status: 'failed', failure: current.failure }) === 'retry') {
        // One forced check per return to the page; do not restart the backoff.
        clearTimer();
        load(true, { autoRetry: false });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [validCwd, path]);

  const displayState: ImageDisplayState =
    cwd === undefined
      ? { status: 'no-provider' }
      : !validCwd
        ? { status: 'no_cwd' }
        : state.status === 'ready'
          ? resolveImageDisplayState(state)
          : state.status === 'failed'
            ? { status: 'failed', failure: state.failure }
            : { status: 'loading' };
  const conversation = cwd !== undefined;

  if (displayState.status === 'ready') {
    const rawImage = (
      <img
        key={`${displayState.url}\u0000${imgNonce}`}
        className={conversation ? 'md-image-thumb' : undefined}
        src={displayState.url}
        alt={alt ?? ''}
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={handleError}
        onLoad={handleLoad}
      />
    );
    const image = withMarkdownTitle(rawImage, title);
    if (onOpenImages && shouldWrapImageButton({ state: 'ready', inLink, hasOpener: Boolean(onOpenImages) })) {
      const openName = displayState.name || alt?.trim() || basenameOf(path);
      return (
        <ImageOpenButton url={displayState.url} name={openName} alt={alt} onOpen={onOpenImages}>
          {image}
        </ImageOpenButton>
      );
    }
    return image;
  }

  const description = describeImageState({
    state: displayState,
    alt,
    name: state.status === 'ready' ? state.name : basenameOf(path),
  });
  const retryVisible = shouldShowRetryButton({ state: displayState, inLink });
  const placeholder = (
    <span className={`md-image-state${conversation ? ' md-image-state-tile' : ''}`} data-path={path}>
      <span className="md-image-state-body" role="img" aria-label={description.ariaLabel}>
        <ImageIcon size={14} aria-hidden />
        {!conversation && description.primary ? (
          <span className="md-image-state-label" aria-hidden="true">
            {description.primary}
          </span>
        ) : null}
        <span className="md-image-state-reason" aria-hidden="true">
          {description.reason}
        </span>
      </span>
      {retryVisible ? (
        <Button variant="ghost" size="sm" onClick={retry}>
          {t`重试`}
        </Button>
      ) : null}
    </span>
  );
  return path ? (
    <Tip text={path} side="top" wide path>
      {placeholder}
    </Tip>
  ) : (
    placeholder
  );
}

/**
 * The custom `img` renderer for Markdown. Local destinations go through the
 * authenticated file API; external images keep the browser's native loading;
 * anchors, mail links, data/blob and bare words render nothing. The component
 * reads provider contexts itself so a cached parsed tree can be reused while
 * the project or handlers change.
 */
export function MarkdownImage({ node: _node, src, alt, title }: ComponentProps<'img'> & { node?: unknown }) {
  // Hooks stay unconditional: streaming can change an image's kind between
  // local and external while it sits at the same position.
  const cwd = useContext(MarkdownImageCwdContext);
  const inLink = useContext(MarkdownLinkContext);
  const onOpenImages = useContext(MarkdownImageOpenContext);
  const classified = classifyMarkdownImage(typeof src === 'string' ? src : undefined);
  if (classified.kind === 'none') return null;
  if (classified.kind === 'external') {
    const conversation = cwd !== undefined;
    const image = withMarkdownTitle(
      conversation ? (
        <img
          className="md-image-thumb"
          src={classified.url}
          alt={alt ?? ''}
          loading="lazy"
          decoding="async"
          draggable={false}
        />
      ) : (
        <img src={classified.url} alt={alt ?? ''} loading="lazy" decoding="async" />
      ),
      title,
    );
    if (
      conversation &&
      onOpenImages &&
      shouldWrapImageButton({ state: 'ready', inLink, hasOpener: Boolean(onOpenImages) })
    ) {
      const name = alt?.trim() || undefined;
      return (
        <ImageOpenButton url={classified.url} name={name} alt={alt} onOpen={onOpenImages}>
          {image}
        </ImageOpenButton>
      );
    }
    return image;
  }
  return (
    <LocalMarkdownImage
      key={`${cwd ?? ''}\u0000${classified.path}`}
      cwd={cwd}
      path={classified.path}
      alt={alt ?? undefined}
      title={title}
    />
  );
}

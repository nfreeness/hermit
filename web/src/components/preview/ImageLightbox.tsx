import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { imageSaveMode, swipeDirection } from '../../utils/image-gallery';
import { useOverlayBack } from '../../utils/overlayBack';
import { ChevronDown, CopyIcon, DownloadIcon, RotateCcwIcon, XIcon, ZoomInIcon, ZoomOutIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

export interface LightboxState {
  sources: string[];
  index: number;
  name?: string;
  /** Per-image titles; when present they take precedence over `name`. */
  names?: string[];
  /** The control that opened the preview; focus returns to it on close. */
  opener?: HTMLElement | null;
}

interface Props {
  state: LightboxState | null;
  onClose: () => void;
  onIndexChange?: (index: number) => void;
  onToast?: ToastNotify;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
// A hard ceiling before allocating a canvas; the platform's own area limit is
// checked on the real canvas, since WebKit's is lower than this.
const MAX_COPY_PIXELS = 32 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

class ImageCopyError extends Error {}

function hasPngSignature(head: Uint8Array): boolean {
  return PNG_SIGNATURE.every((byte, index) => head[index] === byte);
}

async function fetchImageBlob(source: string): Promise<Blob> {
  const response = await fetch(source);
  if (!response.ok) throw new ImageCopyError(t`图片读取失败，请另存为`);
  return response.blob();
}

/**
 * The clipboard only takes `image/png`; a phone photo arrives as JPEG and a
 * write in its own type is rejected. Decode and re-encode rather than hand
 * back the URL: the reader asked for the picture.
 */
async function readImagePng(source: string): Promise<Blob> {
  const blob = await fetchImageBlob(source);
  const head = new Uint8Array(await blob.slice(0, PNG_SIGNATURE.length).arrayBuffer());
  if (hasPngSignature(head)) return blob;

  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new ImageCopyError(t`图片无法解码，请另存为`);
    });
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width <= 0 || height <= 0 || width * height > MAX_COPY_PIXELS) {
      throw new ImageCopyError(t`图片过大，无法复制，请另存为`);
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    if (canvas.width !== width || canvas.height !== height) {
      throw new ImageCopyError(t`图片过大，无法复制，请另存为`);
    }
    const context = canvas.getContext('2d');
    if (!context) throw new ImageCopyError(t`复制失败`);
    // Past its area limit WebKit can hand back a blank backing store instead
    // of throwing, which would put an empty PNG on the clipboard. A far-corner
    // write tells a usable canvas apart before the image is drawn.
    try {
      context.fillStyle = '#000';
      context.fillRect(width - 1, height - 1, 1, 1);
      if (context.getImageData(width - 1, height - 1, 1, 1).data[3] !== 255) {
        throw new ImageCopyError(t`图片过大，无法复制，请另存为`);
      }
      context.clearRect(width - 1, height - 1, 1, 1);
    } catch (error) {
      if (error instanceof ImageCopyError) throw error;
      throw new ImageCopyError(t`图片过大，无法复制，请另存为`);
    }
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((png) => (png ? resolve(png) : reject(new ImageCopyError(t`复制失败`))), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ImageLightbox({ state, onClose, onIndexChange, onToast }: Props) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const swipeRef = useRef<{
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
  } | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const source = state ? state.sources[state.index] : null;
  const many = (state?.sources.length ?? 0) > 1;
  const open = Boolean(state);

  // A phone's back gesture closes the preview instead of walking the page
  // underneath it.
  useOverlayBack(open, onClose);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  // Opening owns the page lock, initial focus and focus restoration. Moving
  // between images inside an open preview must not re-run any of these.
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (!openerRef.current) {
      const active =
        document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement
          : null;
      openerRef.current = state?.opener ?? active;
    }
    const timer = window.setTimeout(() => closeRef.current?.focus(), 20);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = previous;
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) opener.focus();
    };
  }, [open, state?.opener]);

  // Switching image or opening a different gallery at the same index starts
  // unzoomed.
  useEffect(() => {
    if (!state) return;
    reset();
  }, [reset, state?.sources, state?.index]);

  const step = useCallback((delta: number, origin?: { x: number; y: number }) => {
    setZoom((current) => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current + delta));
      if (next === current) return current;
      if (next === 1) {
        setOffset({ x: 0, y: 0 });
        return next;
      }
      if (origin) {
        // The transform scales around the image's own centre, which sits at
        // the viewport centre: the pivot is the pointer's offset from that
        // centre. Using the raw client coordinate instead pushed the image
        // further out with every step, until it left the viewport entirely.
        const ratio = next / current;
        const pivotX = origin.x - window.innerWidth / 2;
        const pivotY = origin.y - window.innerHeight / 2;
        setOffset((offset) => ({
          x: pivotX - (pivotX - offset.x) * ratio,
          y: pivotY - (pivotY - offset.y) * ratio,
        }));
      }
      return next;
    });
  }, []);

  const go = useCallback(
    (direction: -1 | 1) => {
      if (!state || state.sources.length < 2) return;
      const next = (state.index + direction + state.sources.length) % state.sources.length;
      reset();
      onIndexChange?.(next);
    },
    [onIndexChange, reset, state],
  );

  useEffect(() => {
    if (!state) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        go(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        go(1);
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        step(0.5);
      } else if (event.key === '-') {
        event.preventDefault();
        step(-0.5);
      } else if (event.key === '0') {
        event.preventDefault();
        reset();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [go, onClose, reset, state, step]);

  if (!state || !source) return null;

  const copy = () => {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      onToast?.(t`当前环境无法复制图片，请另存为`, { tone: 'error' });
      return;
    }
    // The write has to start inside the click: Safari drops the user
    // activation once an await runs. A promise in the item defers the bytes,
    // not the gesture.
    const png = readImagePng(source);
    png.catch(() => undefined); // readImagePng's failure also surfaces through write()
    try {
      void navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
        () => onToast?.(t`图片已复制`),
        (error: unknown) => onToast?.(error instanceof ImageCopyError ? error.message : t`复制失败`, { tone: 'error' }),
      );
    } catch {
      onToast?.(t`复制失败`, { tone: 'error' });
    }
  };

  const name = state.names?.[state.index]?.trim() || state.name || `image-${state.index + 1}`;
  const saveMode = imageSaveMode(source, window.location.href);

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    dragRef.current = null;
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId) return;
    swipeRef.current = null;
    if (cancelled) return;
    const direction = swipeDirection({
      dx: swipe.lastX - swipe.startX,
      dy: swipe.lastY - swipe.startY,
      zoom,
      pointerType: swipe.pointerType,
    });
    if (direction !== 0) go(direction);
  };

  return createPortal(
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t`图片预览`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="lightbox-top">
        <span className="lightbox-title" aria-live="polite">
          {name}
          {many && (
            <span className="lightbox-count">
              {state.index + 1}/{state.sources.length}
            </span>
          )}
        </span>
        <Tip text={t`关闭预览`} side="bottom">
          <button ref={closeRef} className="lightbox-close" onClick={onClose} aria-label={t`关闭预览`}>
            <XIcon size={18} />
          </button>
        </Tip>
      </div>

      <div
        className={`lightbox-stage ${zoom > 1 ? 'zoomed' : ''}`}
        onWheel={(event) => {
          if (event.deltaY === 0) return;
          event.preventDefault();
          const origin = { x: event.clientX, y: event.clientY };
          step(event.deltaY < 0 ? 0.25 : -0.25, origin);
        }}
        onDoubleClick={() => (zoom === 1 ? setZoom(2) : reset())}
        onPointerDown={(event) => {
          if (zoom > 1) {
            dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
            (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
            return;
          }
          if (!many || event.pointerType === 'mouse' || !event.isPrimary || swipeRef.current) return;
          swipeRef.current = {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
          };
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (drag) {
            setOffset({
              x: drag.ox + event.clientX - drag.x,
              y: drag.oy + event.clientY - drag.y,
            });
            return;
          }
          const swipe = swipeRef.current;
          if (swipe && swipe.pointerId === event.pointerId) {
            swipe.lastX = event.clientX;
            swipe.lastY = event.clientY;
          }
        }}
        onPointerUp={(event) => endPointer(event, false)}
        onPointerCancel={(event) => endPointer(event, true)}
      >
        <img
          src={source}
          alt={name}
          draggable={false}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
          }}
        />
      </div>

      {many && (
        <>
          <Tip text={t`上一张`} side="right">
            <button className="lightbox-nav prev" onClick={() => go(-1)} aria-label={t`上一张`}>
              <ChevronDown size={22} />
            </button>
          </Tip>
          <Tip text={t`下一张`} side="left">
            <button className="lightbox-nav next" onClick={() => go(1)} aria-label={t`下一张`}>
              <ChevronDown size={22} />
            </button>
          </Tip>
        </>
      )}

      <div className="lightbox-toolbar" onPointerDown={(event) => event.stopPropagation()}>
        <Tip text={t`缩小`} side="top">
          <button onClick={() => step(-0.5)} aria-label={t`缩小`}>
            <ZoomOutIcon size={16} />
          </button>
        </Tip>
        <span className="lightbox-zoom">{Math.round(zoom * 100)}%</span>
        <Tip text={t`放大`} side="top">
          <button onClick={() => step(0.5)} aria-label={t`放大`}>
            <ZoomInIcon size={16} />
          </button>
        </Tip>
        <Tip text={t`重置缩放`} side="top">
          <button onClick={reset} aria-label={t`重置缩放`}>
            <RotateCcwIcon size={15} />
          </button>
        </Tip>
        <span className="lightbox-sep" />
        <Tip text={t`复制图片`} side="top">
          <button onClick={() => void copy()} aria-label={t`复制图片`}>
            <CopyIcon size={15} />
          </button>
        </Tip>
        <Tip text={t`另存为`} side="top">
          {saveMode === 'download' ? (
            <a href={source} download={name} aria-label={t`另存为`}>
              <DownloadIcon size={15} />
            </a>
          ) : (
            <a href={source} target="_blank" rel="noreferrer noopener" aria-label={t`另存为`}>
              <DownloadIcon size={15} />
            </a>
          )}
        </Tip>
      </div>
    </div>,
    document.body,
  );
}

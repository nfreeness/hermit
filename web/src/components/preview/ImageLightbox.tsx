import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyTextToClipboard } from '../../utils/clipboard';
import { useOverlayBack } from '../../utils/overlayBack';
import { ChevronDown, CopyIcon, DownloadIcon, RotateCcwIcon, XIcon, ZoomInIcon, ZoomOutIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

export interface LightboxState {
  sources: string[];
  index: number;
  name?: string;
}

interface Props {
  state: LightboxState | null;
  onClose: () => void;
  onIndexChange?: (index: number) => void;
  onToast?: (message: string) => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;

export function ImageLightbox({ state, onClose, onIndexChange, onToast }: Props) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const source = state ? state.sources[state.index] : null;
  const many = (state?.sources.length ?? 0) > 1;

  // A phone's back gesture closes the preview instead of walking the page
  // underneath it.
  useOverlayBack(Boolean(state), onClose);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!state) return;
    reset();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.setTimeout(() => closeRef.current?.focus(), 20);
    return () => {
      document.body.style.overflow = previous;
    };
  }, [state, reset]);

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

  const copy = async () => {
    try {
      const response = await fetch(source);
      const blob = await response.blob();
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
        onToast?.(t`图片已复制`);
        return;
      }
    } catch {
      /* fall back to copying the URL */
    }
    const ok = await copyTextToClipboard(source);
    onToast?.(ok ? t`图片地址已复制` : t`复制失败`);
  };

  const name = state.name || `image-${state.index + 1}`;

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
        <span className="lightbox-title">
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
          if (zoom <= 1) return;
          dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
          (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag) return;
          setOffset({
            x: drag.ox + event.clientX - drag.x,
            y: drag.oy + event.clientY - drag.y,
          });
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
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
          <a href={source} download={name} aria-label={t`另存为`}>
            <DownloadIcon size={15} />
          </a>
        </Tip>
      </div>
    </div>,
    document.body,
  );
}

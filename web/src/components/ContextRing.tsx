import { useEffect, useRef, useState } from 'react';
import type { ContextUsage } from '@hermit/protocol';
import { Tip } from './ui/Tooltip';
import { useOverlayBack } from '../utils/overlayBack';
import { compactNumber } from '../utils/compact-number';
import { PopoverLayer } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { t } from '@lingui/core/macro';

export function ContextRing({
  usage,
  onCompact,
  disabled,
}: {
  usage: ContextUsage | null;
  onCompact: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  // A floating panel on a phone: back closes it before the page underneath.
  useOverlayBack(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      // The panel is a body portal, so it is no longer inside the trigger. The
      // trigger itself must not close on pointerdown: the click that follows
      // would open it again.
      if (ref.current?.contains(event.target as Node)) return;
      if (!isInsideFloatingLayer(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const percentage = usage ? Math.max(0, Math.min(100, usage.percentage)) : 0;
  const tone = !usage ? 'unknown' : percentage >= 90 ? 'danger' : percentage >= 70 ? 'warn' : 'ok';
  const sourceLabel = usage
    ? usage.source === 'context-command'
      ? t`/context 快照`
      : usage.source === 'transcript'
        ? t`从会话记录估算`
        : t`实时用量`
    : '';
  const sourceDetail = usage
    ? [sourceLabel, usage.estimated && usage.source !== 'transcript' ? t`估算` : '', usage.model ?? '']
        .filter(Boolean)
        .join(' · ')
    : '';
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const dash = (percentage / 100) * circumference;

  return (
    <div className="context-ring-wrap" ref={ref}>
      <Tip
        side="top"
        rich
        text={
          usage ? (
            <span className="context-tip">
              <span className="context-tip-title">{t`上下文窗口：`}</span>
              <span className="context-tip-value">
                {t`${Math.round(percentage)}% 已用（剩余 ${100 - Math.round(percentage)}%）`}
              </span>
              <span className="context-tip-meta">
                {t`已用`} {compactNumber(usage.usedTokens)} {t`Token，共`} {compactNumber(usage.maxTokens)}
              </span>
            </span>
          ) : (
            t`上下文用量未知`
          )
        }
      >
        <button
          className="context-ring"
          onClick={() => setOpen((value) => !value)}
          aria-label={t`上下文用量`}
          aria-expanded={open}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r={radius} className="ring-track" />
            {usage && (
              <circle
                cx="12"
                cy="12"
                r={radius}
                className="ring-value"
                strokeDasharray={`${dash} ${circumference - dash}`}
                transform="rotate(-90 12 12)"
              />
            )}
          </svg>
        </button>
      </Tip>

      {open && (
        <PopoverLayer
          anchor={ref.current}
          placement="top-end"
          gap={8}
          maxWidth={274}
          maxHeight={430}
          phonePlacement="floating"
          className="context-popover hm-scroll-reserve"
        >
          <div className="context-popover-head">
            <span>{t`上下文窗口`}</span>
            <span className={`context-percent ${tone}`}>{usage ? `${percentage.toFixed(0)}%` : t`未知`}</span>
          </div>
          {usage ? (
            <>
              <div className="context-numbers">
                {compactNumber(usage.usedTokens)} / {compactNumber(usage.maxTokens)} Token
              </div>
              <div className="context-bar">
                <span style={{ width: `${percentage}%` }} />
              </div>
              <div className="context-meta">{sourceDetail}</div>
              {typeof usage.autoCompactThreshold === 'number' && (
                <div className="context-meta">
                  {t`自动压缩阈值`} {compactNumber(usage.autoCompactThreshold)}
                  {usage.isAutoCompactEnabled === false ? t`（已关闭）` : ''}
                </div>
              )}
              {usage.categories && usage.categories.length > 0 && (
                <div className="context-categories">
                  {usage.categories.slice(0, 8).map((category) => (
                    <div key={`${category.kind}:${category.name}`} className="context-category">
                      <span>{category.name}</span>
                      <span>{compactNumber(category.tokens)}</span>
                    </div>
                  ))}
                </div>
              )}
              <button
                className="btn-ghost context-compact"
                onClick={() => {
                  setOpen(false);
                  onCompact();
                }}
                disabled={disabled}
              >
                {t`压缩上下文`}
              </button>
              <div className="context-note">{t`压缩会发送 /compact，保留会话但重写上下文。`}</div>
            </>
          ) : (
            <div className="empty-hint">{t`暂无上下文数据。运行一轮后会显示，或模型不支持报告。`}</div>
          )}
        </PopoverLayer>
      )}
    </div>
  );
}

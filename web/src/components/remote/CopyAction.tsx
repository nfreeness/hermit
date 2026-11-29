import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../utils/clipboard';
import { CheckIcon, CopyIcon, WarningIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

interface Props {
  text: string;
  /** Select the source text when both clipboard paths fail, so ⌘C still works. */
  onFallbackSelect?: () => void;
}

/**
 * The one copy affordance on this page. It owns the copied/failed feedback so
 * three command rows do not each need their own state in the page hook.
 */
export function CopyAction({ text, onFallbackSelect }: Props) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    const ok = await copyTextToClipboard(text);
    setState(ok ? 'copied' : 'failed');
    if (!ok) onFallbackSelect?.();
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), ok ? 1800 : 2400);
  };

  return (
    <Tip text={state === 'copied' ? t`已复制` : state === 'failed' ? t`复制失败，已选中` : t`复制`} side="top">
      <button type="button" className="message-action" aria-label={t`复制`} onClick={() => void copy()}>
        {state === 'copied' ? (
          <CheckIcon size={14} />
        ) : state === 'failed' ? (
          <WarningIcon size={14} />
        ) : (
          <CopyIcon size={14} />
        )}
      </button>
    </Tip>
  );
}

/** Select a block of text for the manual-copy fallback. */
export function selectContents(node: HTMLElement | null) {
  if (!node) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

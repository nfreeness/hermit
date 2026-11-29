import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import type { Item } from '@hermit/protocol';
import { isDialogOpen } from './ui/Dialog';
import { Input } from './ui/Input';
import { Tip } from './ui/Tooltip';
import { ChevronDown, ChevronUpIcon, SearchIcon, XIcon } from './Icons';
import { useAppShortcut, useShortcutLabel } from '../shortcuts/useShortcut';
import {
  applyFindHighlights,
  clearFindHighlights,
  collectFindMatches,
  scrollToFindMatch,
  type FindMatch,
} from '../search/find-in-page';
import { t } from '@lingui/core/macro';

interface Props {
  sessionId: string;
  /** Recompute when the transcript grows; the array identity changes then. */
  items: Item[];
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Bumped by ⌘F while the bar is already open, so focus returns to the field. */
  focusRequest: number;
  onClose: () => void;
  /** The correction loop that moves the transcript to a match has started/ended. */
  onNavigate?: (active: boolean) => void;
}

const DEBOUNCE_MS = 150;

/**
 * In-conversation find bar. It is not a Dialog: the reader must be able to
 * click a message while it is open. It only owns the input, the count and the
 * two navigation buttons; the matching and highlight engine lives in
 * `search/find-in-page.ts`.
 */
export function FindBar({ sessionId, items, scrollRef, focusRequest, onClose, onNavigate }: Props) {
  const [query, setQuery] = useState('');
  // The frame tint follows keyboard traversal, not the field being focused:
  // ⌘F focuses the input itself, and a text field matches `:focus-visible`
  // even then, so a plain `:has(...)` rule would ring the bar on every open.
  const [tabFocus, setTabFocus] = useState(false);
  const [composing, setComposing] = useState(false);
  const [matches, setMatches] = useState<FindMatch[]>([]);
  const [current, setCurrent] = useState(0);
  const [revealNonce, setRevealNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<FindMatch[]>([]);
  const currentRef = useRef(0);
  const lastQueryRef = useRef(query);
  const lastRevealRef = useRef({ key: '', nonce: 0 });
  const queryRef = useRef(query);
  const scanTimer = useRef<number | null>(null);
  // Navigation generation: a cancelled loop's `onDone` must not end the
  // correction state of the loop that replaced it.
  const navSeqRef = useRef(0);

  matchesRef.current = matches;
  currentRef.current = current;
  queryRef.current = query;

  const runScan = useCallback(() => {
    if (!queryRef.current.trim()) {
      // Streaming keeps scheduling scans; an empty query has nothing to find,
      // and re-setting an empty array every 150ms would re-render for nothing.
      if (matchesRef.current.length > 0) setMatches([]);
      lastQueryRef.current = '';
      return;
    }
    const list = scrollRef.current?.querySelector<HTMLElement>('.message-list');
    if (!list) {
      setMatches([]);
      return;
    }
    const next = collectFindMatches(list, queryRef.current);
    const queryChanged = lastQueryRef.current !== queryRef.current;
    lastQueryRef.current = queryRef.current;
    const activeKey = matchesRef.current[currentRef.current]?.key;
    const restored = activeKey ? next.findIndex((match) => match.key === activeKey) : -1;
    setMatches(next);
    setCurrent(
      queryChanged ? 0 : restored >= 0 ? restored : Math.min(currentRef.current, Math.max(0, next.length - 1)),
    );
  }, [scrollRef]);

  /**
   * One pending scan, never restarted by a new delta. Streaming replaces
   * `items` every few dozen milliseconds, so clearing the timer on each change
   * would starve the scan for the whole reply. The scan reads the DOM at fire
   * time, so the latest text is always included.
   */
  const scheduleScan = useCallback(() => {
    if (scanTimer.current !== null) return;
    scanTimer.current = window.setTimeout(() => {
      scanTimer.current = null;
      runScan();
    }, DEBOUNCE_MS);
  }, [runScan]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [sessionId, focusRequest]);

  useEffect(() => {
    if (scanTimer.current !== null) {
      window.clearTimeout(scanTimer.current);
      scanTimer.current = null;
    }
    if (composing) return;
    scheduleScan();
    return () => {
      if (scanTimer.current !== null) {
        window.clearTimeout(scanTimer.current);
        scanTimer.current = null;
      }
    };
  }, [query, composing, scheduleScan]);

  useEffect(() => {
    if (composing) return;
    scheduleScan();
  }, [items, composing, scheduleScan]);

  useEffect(
    () => () => {
      if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
    },
    [],
  );

  useEffect(() => {
    applyFindHighlights(matches, current);
    const root = scrollRef.current;
    const match = matches[current];
    if (!root || !match) return;
    // Streaming changes the match list every few hundred milliseconds. Only
    // move the transcript when the active match changed or the reader asked
    // for the next/previous one; otherwise the stream would keep yanking the
    // page back to the same row.
    const previous = lastRevealRef.current;
    const shouldReveal = previous.key !== match.key || previous.nonce !== revealNonce;
    lastRevealRef.current = { key: match.key, nonce: revealNonce };
    if (!shouldReveal) return;
    const seq = ++navSeqRef.current;
    onNavigate?.(true);
    const token = { cancelled: false };
    const frame = window.requestAnimationFrame(() =>
      scrollToFindMatch(match, root, token, () => {
        if (seq === navSeqRef.current) onNavigate?.(false);
      }),
    );
    return () => {
      token.cancelled = true;
      window.cancelAnimationFrame(frame);
      // The loop may never have started (a cancelled frame) or may still be
      // waiting for its next tick; either way this generation is over.
      if (seq === navSeqRef.current) onNavigate?.(false);
    };
  }, [matches, current, revealNonce, scrollRef, onNavigate]);

  useEffect(() => () => clearFindHighlights(), []);

  // Escape must work even after the reader clicks into the transcript; the
  // input's own handler only covers the field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Escape during an IME composition cancels the candidate list, not the
      // find bar. Safari can report the press as keyCode 229 without setting
      // isComposing, so both forms are checked.
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || isDialogOpen()) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const step = (delta: 1 | -1) => {
    if (matches.length === 0) return;
    setCurrent((value) => (value + delta + matches.length) % matches.length);
    setRevealNonce((value) => value + 1);
  };

  // The bar owns the step bindings while it is open; closing it unmounts the
  // listeners, so ⌘G outside find does nothing.
  const previousKey = useShortcutLabel('find-previous');
  const nextKey = useShortcutLabel('find-next');
  useAppShortcut('find-previous', () => {
    if (matches.length === 0) return false;
    step(-1);
  });
  useAppShortcut('find-next', () => {
    if (matches.length === 0) return false;
    step(1);
  });

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const total = matches.length;
  const count = query.trim() ? `${total === 0 ? 0 : current + 1}/${total}` : '';

  return (
    <div
      className={`find-bar${tabFocus ? ' is-tab-focus' : ''}`}
      role="search"
      aria-label={t`在对话中查找`}
      onKeyDown={(event) => {
        if (event.key === 'Tab') setTabFocus(true);
      }}
      onPointerDown={() => setTabFocus(false)}
    >
      <SearchIcon size={14} className="find-bar-icon" />
      <Input
        ref={inputRef}
        className="find-bar-input is-seamless"
        value={query}
        spellCheck={false}
        placeholder={t`在对话中查找`}
        aria-label={t`在对话中查找`}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onChange={(event) => {
          setQuery(event.target.value);
          setCurrent(0);
          setRevealNonce((value) => value + 1);
        }}
        onKeyDown={onKeyDown}
      />
      <Tip text={total >= 500 ? t`最多显示 500 个匹配` : undefined}>
        <span className={`find-bar-count${query.trim() && total === 0 ? ' empty' : ''}`} aria-live="polite">
          {count}
        </span>
      </Tip>
      <Tip text={t`上一个匹配 (Shift+Enter${previousKey ? ` / ${previousKey}` : ''})`}>
        <button
          type="button"
          className="btn-icon is-compact find-bar-btn"
          aria-label={t`上一个匹配`}
          disabled={total === 0}
          onClick={() => step(-1)}
        >
          <ChevronUpIcon size={14} />
        </button>
      </Tip>
      <Tip text={t`下一个匹配 (Enter${nextKey ? ` / ${nextKey}` : ''})`}>
        <button
          type="button"
          className="btn-icon is-compact find-bar-btn"
          aria-label={t`下一个匹配`}
          disabled={total === 0}
          onClick={() => step(1)}
        >
          <ChevronDown size={14} />
        </button>
      </Tip>
      <span className="find-bar-sep" aria-hidden />
      <Tip text={t`关闭 (Esc)`}>
        <button type="button" className="btn-icon is-compact find-bar-btn" aria-label={t`关闭查找`} onClick={onClose}>
          <XIcon size={14} />
        </button>
      </Tip>
    </div>
  );
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import type { FoldedReplies, Item, TimelineDetail, TurnChanges } from '@hermit/protocol';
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
import {
  collectFindIndexMatches,
  itemSearchBlocks,
  transcriptNoticeBlocks,
  turnSearchBlocks,
  MAX_FIND_MATCHES,
  type FindBlock,
  type IndexFindMatch,
  type TurnSearchContext,
} from '../search/findIndex';
import { resolveViewRowItem, type ViewRow } from '../state/rowDesc';
import { useClientStores } from '../state/clientStoreProvider';
import type { TranscriptNoticeKey } from '../utils/transcriptNotice';
import { t } from '@lingui/core/macro';

interface Props {
  sessionId: string;
  /** Structural rows; item text is read from the stores on scan. */
  rows: readonly ViewRow[];
  /** Maps a view row key to the rendered row key (`data-transcript-row`). */
  rowKeyOf?: ReadonlyMap<string, string>;
  /** Client-side notice rows (rendered before the view rows), in rendered order. */
  noticeRows?: readonly TranscriptNoticeKey[];
  questionTools: ReadonlySet<string>;
  /** Display level, so an unmounted turn row is indexed in the fold state it would mount with. */
  timeline: TimelineDetail;
  /** Which prose a folded turn keeps visible. */
  foldedReplies: FoldedReplies;
  /** Rendered row key of the live turn, if any. */
  liveRowKey: string | null;
  /** Turns stopped by the reader: their fold control is disabled, so they stay open. */
  abortedTurnIds: ReadonlySet<string>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Bumped by ⌘F while the bar is already open, so focus returns to the field. */
  focusRequest: number;
  onClose: () => void;
  /** The correction loop that moves the transcript to a match has started/ended. */
  onNavigate?: (active: boolean) => void;
  /** Scroll the virtual transcript so a row mounts before precise alignment. */
  onRevealRow?: (rowKey: string) => void;
}

const DEBOUNCE_MS = 150;
const NO_NOTICE_ROWS: readonly TranscriptNoticeKey[] = [];

interface RowGroup {
  rowKey: string;
  turnId: string | null;
  items: { itemId: string; item: Item }[];
  /** Data-side blocks for a row that has no view items (client notices). */
  blocks?: FindBlock[];
}

/**
 * In-conversation find bar. It is not a Dialog: the reader must be able to
 * click a message while it is open.
 *
 * Matching semantics follow the rendered page: mounted rows are read from the
 * DOM with the same collector that produces the highlight ranges, and rows
 * that the virtualizer has unmounted are derived from item data with the same
 * Markdown/fold rules (`search/findIndex.ts`). Both sides number matches by
 * rendered row key + ordinal, so index hits, DOM highlights and scroll targets
 * agree across multi-item turn rows and unmounted rows.
 */
export function FindBar({
  sessionId,
  rows,
  rowKeyOf,
  noticeRows = NO_NOTICE_ROWS,
  questionTools,
  timeline,
  foldedReplies,
  liveRowKey,
  abortedTurnIds,
  scrollRef,
  focusRequest,
  onClose,
  onNavigate,
  onRevealRow,
}: Props) {
  const stores = useClientStores();
  const [query, setQuery] = useState('');
  // The frame tint follows keyboard traversal, not the field being focused:
  // ⌘F focuses the input itself, and a text field matches `:focus-visible`
  // even then, so a plain `:has(...)` rule would ring the bar on every open.
  const [tabFocus, setTabFocus] = useState(false);
  const [composing, setComposing] = useState(false);
  const [matches, setMatches] = useState<IndexFindMatch[]>([]);
  const [current, setCurrent] = useState(0);
  const [revealNonce, setRevealNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<IndexFindMatch[]>([]);
  const currentRef = useRef(0);
  const lastQueryRef = useRef(query);
  const lastRevealRef = useRef({ key: '', nonce: 0 });
  const queryRef = useRef(query);
  const rowsRef = useRef(rows);
  const rowKeyOfRef = useRef(rowKeyOf);
  const noticeRowsRef = useRef(noticeRows);
  const questionToolsRef = useRef(questionTools);
  const timelineRef = useRef(timeline);
  const foldedRepliesRef = useRef(foldedReplies);
  const liveRowKeyRef = useRef(liveRowKey);
  const abortedTurnIdsRef = useRef(abortedTurnIds);
  const scanTimer = useRef<number | null>(null);
  // Navigation generation: a cancelled loop's `onDone` must not end the
  // correction state of the loop that replaced it.
  const navSeqRef = useRef(0);

  matchesRef.current = matches;
  currentRef.current = current;
  queryRef.current = query;
  rowsRef.current = rows;
  rowKeyOfRef.current = rowKeyOf;
  noticeRowsRef.current = noticeRows;
  questionToolsRef.current = questionTools;
  timelineRef.current = timeline;
  foldedRepliesRef.current = foldedReplies;
  liveRowKeyRef.current = liveRowKey;
  abortedTurnIdsRef.current = abortedTurnIds;

  const runScan = useCallback(() => {
    if (!queryRef.current.trim()) {
      // Streaming keeps scheduling scans; an empty query has nothing to find,
      // and re-setting an empty array every 150ms would re-render for nothing.
      if (matchesRef.current.length > 0) setMatches([]);
      lastQueryRef.current = '';
      return;
    }
    const query = queryRef.current;
    const { transcript, runs } = stores;
    const groups = new Map<string, RowGroup>();
    // Client notices render before the view rows and are not view rows; seed
    // them so their mounted DOM text and unmounted localized text are counted
    // in the same order.
    for (const noticeKey of noticeRowsRef.current) {
      groups.set(noticeKey, {
        rowKey: noticeKey,
        turnId: null,
        items: [],
        blocks: transcriptNoticeBlocks(noticeKey),
      });
    }
    const turns = transcript.getMeta()?.turns;
    const changesByTurn = new Map<string, TurnChanges>();
    if (turns) {
      for (const turn of turns) if (turn.changes) changesByTurn.set(turn.id, turn.changes);
    }
    for (const row of rowsRef.current) {
      const rowKey = rowKeyOfRef.current?.get(row.key) ?? row.key;
      const detail = row.detailId ? transcript.getItem(row.detailId) : undefined;
      const live = row.liveRunId && row.liveItemId ? runs.getItem(row.liveRunId, row.liveItemId) : undefined;
      const item = resolveViewRowItem(row, detail, live, questionToolsRef.current);
      let group = groups.get(rowKey);
      if (!group) {
        group = { rowKey, turnId: row.desc.turnId, items: [] };
        groups.set(rowKey, group);
      }
      if (!group.turnId && row.desc.turnId) group.turnId = row.desc.turnId;
      if (item) group.items.push({ itemId: row.desc.id, item });
    }

    const list = scrollRef.current?.querySelector<HTMLElement>('.message-list') ?? null;
    const domMatches: FindMatch[] = list ? collectFindMatches(list, query) : [];
    const domByRow = new Map<string, FindMatch[]>();
    for (const match of domMatches) {
      if (!match.rowKey) continue;
      const bucket = domByRow.get(match.rowKey);
      if (bucket) bucket.push(match);
      else domByRow.set(match.rowKey, [match]);
    }
    const mountedRows = new Set<string>();
    if (list) {
      for (const element of list.querySelectorAll<HTMLElement>('[data-transcript-row]')) {
        const key = element.dataset.transcriptRow;
        if (key) mountedRows.add(key);
      }
    }

    const next: IndexFindMatch[] = [];
    for (const group of groups.values()) {
      if (mountedRows.has(group.rowKey)) {
        // Mounted rows are the rendered page: its text, its fold and
        // disclosure state, and its DOM ordinals are the single source.
        for (const match of domByRow.get(group.rowKey) ?? []) {
          next.push({
            key: `${group.rowKey}:${match.ordinal}`,
            rowKey: group.rowKey,
            itemId: match.itemId,
            blockIndex: match.blockIndex,
            at: match.at,
            length: match.length,
            ordinal: match.ordinal,
          });
          if (next.length >= MAX_FIND_MATCHES) break;
        }
      } else {
        let blocks: FindBlock[];
        if (group.blocks) {
          blocks = group.blocks;
        } else if (group.items.some((entry) => entry.item.kind === 'assistant')) {
          const ctx: TurnSearchContext = {
            active: group.rowKey === liveRowKeyRef.current,
            aborted: group.turnId !== null && abortedTurnIdsRef.current.has(group.turnId),
            changes: group.turnId ? changesByTurn.get(group.turnId) : undefined,
            timeline: timelineRef.current,
            foldedReplies: foldedRepliesRef.current,
          };
          blocks = turnSearchBlocks(group.items, ctx);
        } else {
          blocks = group.items.flatMap((entry) =>
            itemSearchBlocks(entry.item).map((entryBlock) => ({ itemId: entry.itemId, text: entryBlock.text })),
          );
        }
        const dataMatches = collectFindIndexMatches(
          [{ rowKey: group.rowKey, blocks }],
          query,
          MAX_FIND_MATCHES - next.length,
        );
        next.push(...dataMatches);
      }
      if (next.length >= MAX_FIND_MATCHES) break;
    }

    const queryChanged = lastQueryRef.current !== query;
    lastQueryRef.current = query;
    const activeKey = matchesRef.current[currentRef.current]?.key;
    const restored = activeKey ? next.findIndex((match) => match.key === activeKey) : -1;
    setMatches(next);
    setCurrent(
      queryChanged ? 0 : restored >= 0 ? restored : Math.min(currentRef.current, Math.max(0, next.length - 1)),
    );
  }, [stores, scrollRef]);

  /**
   * One pending scan, never restarted by a new delta. Streaming replaces item
   * text every few dozen milliseconds, so clearing the timer on each change
   * would starve the scan for the whole reply. The scan reads the stores and
   * the mounted DOM at fire time, so the latest text and fold state are always
   * included.
   */
  const scheduleScan = useCallback(() => {
    if (scanTimer.current !== null) return;
    scanTimer.current = window.setTimeout(() => {
      scanTimer.current = null;
      runScan();
    }, DEBOUNCE_MS);
  }, [runScan]);

  /** Highlight every rendered occurrence and mark the DOM match for the active hit. */
  const syncDomHighlights = useCallback((): FindMatch[] => {
    const list = scrollRef.current?.querySelector<HTMLElement>('.message-list');
    const query = queryRef.current.trim();
    if (!list || !query || matchesRef.current.length === 0) {
      applyFindHighlights([], 0);
      return [];
    }
    const dom = collectFindMatches(list, query);
    const active = matchesRef.current[currentRef.current];
    let activeIndex = -1;
    if (active) {
      activeIndex = dom.findIndex((match) => match.rowKey === active.rowKey && match.ordinal === active.ordinal);
      if (activeIndex < 0) activeIndex = dom.findIndex((match) => match.rowKey === active.rowKey);
    }
    applyFindHighlights(dom, activeIndex);
    return dom;
  }, [scrollRef]);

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
  }, [
    rows,
    rowKeyOf,
    noticeRows,
    questionTools,
    timeline,
    foldedReplies,
    liveRowKey,
    abortedTurnIds,
    composing,
    scheduleScan,
  ]);

  // Content updates (streamed tokens) do not change the row structure; rescan
  // from the stores directly so unmounted rows stay current too. Turns carry
  // the changes-card note, which updates with meta.
  useEffect(() => {
    const onAny = () => scheduleScan();
    const offTranscript = stores.transcript.subscribeAny(onAny);
    const offMeta = stores.transcript.subscribeMeta(onAny);
    const offRuns = stores.runs.subscribeAll(onAny);
    return () => {
      offTranscript();
      offMeta();
      offRuns();
    };
  }, [stores, scheduleScan]);

  useEffect(
    () => () => {
      if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
    },
    [],
  );

  // Newly mounted rows (virtual scroll, folding, streamed content, a row body
  // the reader opened) change both the highlight ranges and the rendered text
  // the index must count. Text changes arrive as characterData mutations, not
  // only as child-list changes.
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        syncDomHighlights();
        scheduleScan();
      });
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [scrollRef, syncDomHighlights, scheduleScan]);

  useEffect(() => {
    syncDomHighlights();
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
    let frame = 0;
    let tries = 0;
    const finish = () => {
      if (seq === navSeqRef.current) onNavigate?.(false);
    };
    const tick = () => {
      if (token.cancelled) {
        finish();
        return;
      }
      const dom = syncDomHighlights();
      const target =
        dom.find((entry) => entry.rowKey === match.rowKey && entry.ordinal === match.ordinal) ??
        dom.find((entry) => entry.rowKey === match.rowKey);
      if (target) {
        scrollToFindMatch(target, root, token, finish);
        return;
      }
      tries += 1;
      if (tries === 1 || tries === 4 || tries === 12) onRevealRow?.(match.rowKey);
      if (tries > 40) {
        finish();
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      token.cancelled = true;
      window.cancelAnimationFrame(frame);
      // The loop may never have started (a cancelled frame) or may still be
      // waiting for its next tick; either way this generation is over.
      finish();
    };
  }, [matches, current, revealNonce, scrollRef, onNavigate, onRevealRow, syncDomHighlights]);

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

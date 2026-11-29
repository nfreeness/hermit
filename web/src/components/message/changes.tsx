/**
 * The per-turn changes card: the files a turn wrote, a hover diff preview, and
 * the file list that opens the review panel.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TurnChanges, TurnFileDiff } from '@hermit/protocol';
import { diffRows } from '../diff-rows';
import { ArrowUpRightIcon, ChevronDown, ChevronUpIcon, FileDiffIcon } from '../Icons';
import { MOBILE_QUERY, isPhoneLayout } from '../../utils/media';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

// Tool-routed edits are marked opaque by the transcript, but the card is a
// file summary: naming the tools that may be missing made it read as an error
// instead of a footnote. Other partial reasons still show.
function partialNote(partial: NonNullable<TurnChanges['partial']>): string {
  return partial
    .map((item) => {
      switch (item) {
        case 'opaque-tool':
          return null;
        case 'interrupted':
          return t`本轮被中断，列表可能不完整`;
        case 'binary':
          return t`二进制文件只显示统计`;
        case 'diff-too-large':
          return t`diff 过大，已截断`;
        default:
          return null;
      }
    })
    .filter((note): note is string => note !== null)
    .join(' · ');
}

/** Read-only diff shown above the card when a file row is selected. */
function PreviewDiff({ diff }: { diff: TurnFileDiff }) {
  const rows = useMemo(() => diffRows(diff.hunks), [diff]);
  if (diff.binary) {
    return <div className="tc-preview-note">{t`二进制文件，暂不显示内容`}</div>;
  }
  if (rows.length === 0) {
    return <div className="tc-preview-note">{t`暂无可显示的 diff`}</div>;
  }
  return (
    <div className="tc-diff">
      {rows.map((row, index) =>
        row.kind === 'gap' ? (
          <div className="tc-diff-gap" key={index} />
        ) : (
          <div className={`tc-diff-line diff-${row.kind}`} key={index}>
            <span className="tc-diff-no">{row.oldNo ?? ''}</span>
            <span className="tc-diff-no">{row.newNo ?? ''}</span>
            <span className="tc-diff-mark">{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ''}</span>
            <span className="tc-diff-text">{row.text || ' '}</span>
          </div>
        ),
      )}
      {diff.truncated && <div className="tc-preview-note">{t`diff 过大，已截断`}</div>}
    </div>
  );
}

interface PreviewBox {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

// Matches deepseek-harness's preview hover card: dwell before opening, and a
// pointer grace long enough to cross the gap into the card and back.
const PREVIEW_OPEN_DELAY_MS = 500;
const PREVIEW_CLOSE_GRACE_MS = 200;

/**
 * The files one assistant turn wrote. The header opens the review panel and,
 * on hover, swaps the line counts for the open hint. A file row previews its
 * diff after a short hover and opens that file in the panel when clicked.
 * A turn that wrote a single file shows only the header, which names the file
 * and previews it. Only the list's own footer folds it, so the title stays a
 * single "open" target. Subagent edits are listed separately, matching who
 * made them.
 */
export function TurnChangesCard({
  changes,
  turnId,
  onOpen,
  onPreviewDiff,
}: {
  changes: TurnChanges;
  turnId: string;
  onOpen?: (turnId: string, filePath?: string, agentId?: string) => void;
  onPreviewDiff?: (turnId: string, filePath: string) => Promise<TurnFileDiff | null>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewDiff, setPreviewDiff] = useState<TurnFileDiff | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewBox, setPreviewBox] = useState<PreviewBox | null>(null);
  const [phone, setPhone] = useState(isPhoneLayout);
  const previewAnchor = useRef<HTMLElement | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimer.current === null) return;
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };

  const clearCloseTimer = () => {
    if (closeTimer.current === null) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };

  // Touching a row on a phone must open the review panel, not a hover card;
  // the same applies when a desktop window turns into the phone layout.
  useEffect(() => {
    const media = window.matchMedia(MOBILE_QUERY);
    const update = () => {
      const matches = media.matches;
      setPhone(matches);
      if (!matches) return;
      if (hoverTimer.current !== null) {
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = null;
      }
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
      previewAnchor.current = null;
      setPreviewPath(null);
      setPreviewBox(null);
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(
    () => () => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const closePreview = () => {
    clearHoverTimer();
    clearCloseTimer();
    setPreviewPath(null);
    setPreviewBox(null);
  };

  // Leaving the row only arms the close: the pointer needs the grace period to
  // reach the floating card, and entering the card cancels it.
  const scheduleClosePreview = () => {
    clearHoverTimer();
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setPreviewPath(null);
      setPreviewBox(null);
    }, PREVIEW_CLOSE_GRACE_MS);
  };

  const cancelClosePreview = () => {
    clearCloseTimer();
    clearHoverTimer();
  };

  // The anchor moves only when the preview actually opens. Rows sit flush, and
  // the card stops 8px above its row, so crossing from a row into an open
  // preview passes over the row above it; retargeting the anchor at hover
  // intent would move the shown card on the next scroll when that intent is
  // cancelled by entering the card.
  const schedulePreview = (filePath: string, row: HTMLElement) => {
    if (phone) return;
    cancelClosePreview();
    if (previewPath === filePath) return;
    clearHoverTimer();
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      previewAnchor.current = row;
      setPreviewPath(filePath);
    }, PREVIEW_OPEN_DELAY_MS);
  };

  // Anchor the floating preview to its row and size it against the viewport,
  // so a long file list never pushes the card or the preview out of view.
  useLayoutEffect(() => {
    if (!previewPath) {
      setPreviewBox(null);
      return;
    }
    const measure = () => {
      const row = previewAnchor.current;
      if (!row?.isConnected) {
        setPreviewPath(null);
        return;
      }
      const rect = row.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      if (rect.bottom < 0 || rect.top > viewportHeight) {
        setPreviewPath(null);
        return;
      }
      const margin = 8;
      const card = row.closest<HTMLElement>('.turn-changes');
      const cardRect = card?.getBoundingClientRect() ?? rect;
      // Narrower than the card by a small inset on each side, so the preview
      // reads as a layer over the list rather than a second card at full width.
      const inset = 24;
      const width = Math.min(Math.max(cardRect.width - inset * 2, 200), Math.max(200, viewportWidth - margin * 2));
      const left = Math.max(margin, Math.min(cardRect.left + inset, viewportWidth - margin - width));
      const above = rect.top - margin * 2;
      const below = viewportHeight - rect.bottom - margin * 2;
      const placeBelow = above < 200 && below > above;
      const maxHeight = Math.max(120, Math.min(420, placeBelow ? below : above));
      setPreviewBox({
        left,
        width,
        maxHeight,
        ...(placeBelow ? { top: rect.bottom + margin } : { bottom: viewportHeight - rect.top + margin }),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [previewPath]);

  useEffect(() => {
    if (!previewPath || !onPreviewDiff) return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewDiff(null);
    setPreviewError(null);
    void onPreviewDiff(turnId, previewPath)
      .then((diff) => {
        if (!cancelled) setPreviewDiff(diff);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreviewError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [previewPath, turnId, onPreviewDiff]);

  useEffect(() => {
    if (!previewPath) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePreview();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [previewPath]);
  const files = changes.files;
  const subagents = changes.subagents ?? [];
  const shown = expanded ? files : files.slice(0, 3);
  const hidden = files.length - shown.length;
  // A file can be touched by both the main agent and a subagent; the header
  // counts distinct paths, matching the list the panel shows.
  const total = new Set([
    ...files.map((file) => file.path),
    ...subagents.flatMap((sub) => sub.files.map((file) => file.path)),
  ]).size;
  const additions = changes.additions + subagents.reduce((sum, sub) => sum + sub.additions, 0);
  const deletions = changes.deletions + subagents.reduce((sum, sub) => sum + sub.deletions, 0);
  if (total === 0) return null;
  // One file needs no list: the header names it, previews its diff on hover and
  // opens it on click. The path can belong to a subagent instead of the main
  // agent, matching how `openDefault` resolves the target.
  const singlePath = total === 1 ? (files[0]?.path ?? subagents.flatMap((sub) => sub.files)[0]?.path) : undefined;
  const singleName = singlePath ? singlePath.slice(singlePath.lastIndexOf('/') + 1) : '';
  const open = (filePath?: string, agentId?: string) => onOpen?.(turnId, filePath, agentId);
  // A turn can have no main-agent file of its own but still contain a
  // subagent's edits; the header then lands on the first subagent.
  const openDefault = () => {
    closePreview();
    if (files.length > 0) open(files[0]!.path);
    else open(undefined, subagents[0]!.agentId);
  };
  const note = changes.partial ? partialNote(changes.partial) : '';
  const preview =
    previewPath && previewBox
      ? createPortal(
          <div
            className="tc-preview"
            style={{
              left: previewBox.left,
              width: previewBox.width,
              maxHeight: previewBox.maxHeight,
              ...(previewBox.top !== undefined ? { top: previewBox.top } : {}),
              ...(previewBox.bottom !== undefined ? { bottom: previewBox.bottom } : {}),
            }}
            role="dialog"
            aria-label={t`文件改动预览`}
            onMouseEnter={cancelClosePreview}
            onMouseLeave={scheduleClosePreview}
          >
            <div className="tc-preview-head">
              <Tip text={previewPath} side="top" wide>
                <span className="tc-preview-path">{previewPath}</span>
              </Tip>
              {previewDiff && (
                <span className="tc-preview-stat">
                  <span className="tc-add">+{previewDiff.additions}</span>{' '}
                  <span className="tc-del">−{previewDiff.deletions}</span>
                </span>
              )}
            </div>
            <div className="tc-preview-body hm-scroll-reserve">
              {previewLoading && (
                <div className="tc-preview-loading">
                  <span className="spinner dark" />
                </div>
              )}
              {!previewLoading && previewError && <div className="tc-preview-note">{previewError}</div>}
              {!previewLoading && !previewError && previewDiff && <PreviewDiff diff={previewDiff} />}
            </div>
          </div>,
          document.body,
        )
      : null;
  return (
    <div className="turn-changes">
      {preview}
      <div
        className="tc-head"
        onMouseEnter={singlePath ? (event) => schedulePreview(singlePath, event.currentTarget) : undefined}
        onMouseLeave={singlePath ? scheduleClosePreview : undefined}
      >
        <button className="tc-head-main" onClick={openDefault}>
          <span className="tc-icon">
            <FileDiffIcon size={18} />
          </span>
          <span className="tc-head-text">
            <span className="tc-title">{singlePath ? t`已编辑 ${singleName}` : t`已编辑 ${total} 个文件`}</span>
            <Tip text={t`累计增删行数，同一文件多次编辑按次累加`} wide>
              <span className="tc-stats">
                <span className="tc-add">+{additions}</span> <span className="tc-del">−{deletions}</span>
              </span>
            </Tip>
            <span className="tc-hint">
              {t`在侧边栏查看`}
              <ArrowUpRightIcon size={12} />
            </span>
          </span>
        </button>
        <button className="tc-open" onClick={openDefault}>
          {t`查看变更`}
        </button>
      </div>
      {!singlePath && (shown.length > 0 || subagents.length > 0) && (
        <div className="tc-files">
          {shown.map((file) => (
            <button
              className="tc-file"
              key={file.path}
              onMouseEnter={(event) => schedulePreview(file.path, event.currentTarget)}
              onMouseLeave={scheduleClosePreview}
              onClick={() => {
                closePreview();
                open(file.path);
              }}
            >
              <span className="tc-file-path">{file.path}</span>
              <span className="tc-file-stat">
                {file.binary ? (
                  t`二进制`
                ) : (
                  <>
                    <span className="tc-add">+{file.additions}</span> <span className="tc-del">−{file.deletions}</span>
                  </>
                )}
              </span>
            </button>
          ))}
          {files.length > 3 && (
            <button
              className="tc-more"
              onMouseEnter={closePreview}
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
            >
              <span>{expanded ? t`收起文件` : t`再显示 ${hidden} 个文件`}</span>
              {expanded ? <ChevronUpIcon size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          {subagents.map((sub) => (
            <button
              className="tc-file tc-sub"
              key={sub.agentId}
              onMouseEnter={closePreview}
              onClick={() => {
                closePreview();
                open(undefined, sub.agentId);
              }}
            >
              <span className="tc-file-path">{t`子代理 · ${sub.files.length} 个文件`}</span>
              <span className="tc-file-stat">
                <span className="tc-add">+{sub.additions}</span> <span className="tc-del">−{sub.deletions}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {note && <div className="tc-note">{note}</div>}
    </div>
  );
}

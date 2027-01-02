import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { tokenizeQuery } from '@hermit/protocol/search';
import type { ProjectInfo, SearchRange, SessionSearchGroup, SessionSummary } from '@hermit/protocol';
import { Dialog } from './ui/Dialog';
import { Input } from './ui/Input';
import { Kbd } from './ui/Kbd';
import { ChevronLeftIcon, MessageIcon, SearchIcon, XIcon } from './Icons';
import { Highlighted, rangesForTerms } from '../search/highlight';
import { useSessionSearch } from '../search/useSessionSearch';
import { projectForPath, projectMembership } from '../utils/projectPaths';
import { useSessionStructureVersion } from '../state/clientStoreHooks';
import { useClientStores } from '../state/clientStoreContext';
import { t } from '@lingui/core/macro';

interface Props {
  open: boolean;
  projects: ProjectInfo[];
  onClose: () => void;
  /** `itemId` is the row to reveal; null for a title-only hit. */
  onOpen: (sessionId: string, itemId: string | null) => void;
  /** Phone: fill the visible viewport instead of a bottom sheet under the keyboard. */
  phone?: boolean;
}

interface RowSession {
  id: string;
  projectId: string;
  projectPath: string;
  title: string;
  createdAt: string | null;
  updatedAt: string;
}

interface Row {
  key: string;
  session: RowSession;
  titleRanges: SearchRange[];
  snippet: string | null;
  snippetRanges: SearchRange[];
  itemId: string | null;
}

const RECENT_LIMIT = 8;
const LOCAL_LIMIT = 8;

function projectName(projectId: string, projectPath: string, projects: ProjectInfo[]): string {
  const known = projectForPath(projects, projectPath) ?? projects.find((project) => project.id === projectId);
  if (known?.name) return known.name;
  return projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
}

function localTitleRows(sessions: SessionSummary[], terms: readonly string[], existing: ReadonlySet<string>): Row[] {
  if (terms.length === 0) return [];
  const rows: Row[] = [];
  for (const session of sessions) {
    if (rows.length >= LOCAL_LIMIT) break;
    if (existing.has(session.id)) continue;
    if (session.archivedAt) continue;
    const title = session.title;
    if (!title) continue;
    const lower = title.toLowerCase();
    if (!terms.every((term) => lower.includes(term))) continue;
    rows.push({
      key: `local:${session.id}`,
      session: {
        id: session.id,
        projectId: session.projectId,
        projectPath: session.projectPath,
        title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
      titleRanges: rangesForTerms(title, terms),
      snippet: null,
      snippetRanges: [],
      itemId: null,
    });
  }
  return rows;
}

function groupRow(group: SessionSearchGroup): Row {
  const hit = group.hits[0];
  return {
    key: `server:${group.session.id}`,
    session: group.session,
    titleRanges: group.titleRanges,
    snippet: hit?.snippet ?? null,
    snippetRanges: hit?.ranges ?? [],
    // Only the opening prompt (or peer message) is anchored in the transcript.
    // An assistant row from a legacy transcript has no turn id and no anchor;
    // passing its item id would make jumpToItem scroll to nothing.
    itemId: hit ? (hit.turnId ?? (hit.role === 'user' || hit.role === 'agent' ? hit.itemId : null)) : null,
  };
}

/**
 * ⌘K conversation palette: a query field on top, one row per conversation,
 * keyboard selection, and a recents list before anything is typed.
 */
export function SearchPalette({ open, projects, onClose, onOpen, phone = false }: Props) {
  const sessionStore = useClientStores().sessions;
  const structureVersion = useSessionStructureVersion();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  // The frame tint is for keyboard traversal, not for the input simply being
  // focused: a text field matches `:focus-visible` even when the panel opened
  // and focused it by itself, which would draw a ring nobody asked for.
  const [tabFocus, setTabFocus] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listId = useId();
  // The phone opens search as a pushed page. Keep it mounted for the exit
  // slide so the conversation is revealed by the animation, not a hard cut.
  const [phoneMounted, setPhoneMounted] = useState(open);
  const [phoneClosing, setPhoneClosing] = useState(false);

  useEffect(() => {
    if (!phone) {
      // Rotating into the desktop shell unmounts the phone page; do not keep
      // its mounted state for a later phone render with `open` already false.
      if (phoneMounted) setPhoneMounted(false);
      if (phoneClosing) setPhoneClosing(false);
      return;
    }
    if (open) {
      setPhoneMounted(true);
      setPhoneClosing(false);
      return;
    }
    if (!phoneMounted) return;
    setPhoneClosing(true);
    // Matches the 220ms slide below; the page unmounts after it.
    const timer = window.setTimeout(() => {
      setPhoneMounted(false);
      setPhoneClosing(false);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [open, phone, phoneMounted, phoneClosing]);

  const visible = phone ? phoneMounted : open;
  const closing = phone && phoneClosing;

  const terms = useMemo(() => tokenizeQuery(query), [query]);
  const trimmed = query.trim();
  const search = useSessionSearch(query, open);

  // The sidebar only shows user-added projects. Recents and the local title
  // fallback must use the same list, or removing a project would leave its
  // transcripts searchable here. Duplicate ids (one transcript under two cwd
  // folders) collapse to the newest summary, like the sidebar.
  const visibleSessions = useMemo(() => {
    const knownPaths = projectMembership(projects);
    const byId = new Map<string, SessionSummary>();
    for (const session of sessionStore.getStructureSnapshot()) {
      if (!knownPaths.has(session.projectPath)) continue;
      const current = byId.get(session.id);
      if (!current || session.updatedAt > current.updatedAt) {
        byId.set(session.id, session);
      }
    }
    return [...byId.values()];
  }, [structureVersion, projects, sessionStore]);

  const recentRows = useMemo<Row[]>(() => {
    if (trimmed) return [];
    // This list has no pinned group, so recency
    // alone decides the order. Archived chats live in settings, not here.
    return visibleSessions
      .filter((session) => !session.archivedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, RECENT_LIMIT)
      .map((session) => ({
        key: `recent:${session.id}`,
        session: {
          id: session.id,
          projectId: session.projectId,
          projectPath: session.projectPath,
          title: session.title || t`未命名会话`,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
        titleRanges: [],
        snippet: null,
        snippetRanges: [],
        itemId: null,
      }));
  }, [visibleSessions, trimmed]);

  const rows = useMemo<Row[]>(() => {
    if (!trimmed) return recentRows;
    const serverRows = (search.result?.groups ?? []).map(groupRow);
    const seen = new Set(serverRows.map((row) => row.session.id));
    // A session created after the last index pass still deserves an instant
    // title hit from the sidebar's own list.
    const localRows = localTitleRows(visibleSessions, terms, seen);
    return [...serverRows, ...localRows];
  }, [trimmed, recentRows, search.result, visibleSessions, terms]);

  useLayoutEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    // Dialog moves focus to the first control; select the text so typing
    // replaces the previous query instead of appending to it. Layout effect:
    // a reopened palette must not paint the previous query for one frame.
    window.setTimeout(() => inputRef.current?.select(), 0);
    setTabFocus(false);
  }, [open]);

  useEffect(() => {
    setActive((current) => (rows.length === 0 ? 0 : Math.min(current, rows.length - 1)));
    rowRefs.current.length = rows.length;
  }, [rows.length]);

  useEffect(() => {
    rowRefs.current[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, rows.length]);

  const openRow = (row: Row | undefined) => {
    if (!row) return;
    onOpen(row.session.id, row.itemId);
    onClose();
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (rows.length > 0) setActive((current) => (current + 1) % rows.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length > 0) {
        setActive((current) => (current - 1 + rows.length) % rows.length);
      }
      return;
    }
    if (event.key === 'PageDown') {
      event.preventDefault();
      setActive((current) => Math.min(current + 6, Math.max(0, rows.length - 1)));
      return;
    }
    if (event.key === 'PageUp') {
      event.preventDefault();
      setActive((current) => Math.max(0, current - 6));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      openRow(rows[active]);
    }
  };

  const index = search.result?.index;
  const indexNote = !index
    ? null
    : !index.ready
      ? t`正文索引准备中 ${index.indexed}/${index.total}`
      : index.textBuilding
        ? t`正文索引补齐中 ${index.textIndexed ?? 0}/${index.textTotal ?? 0}`
        : index.degraded
          ? t`部分会话索引失败，结果可能不完整`
          : null;
  const indexBuilding = Boolean(index && (!index.ready || index.textBuilding));
  const status = !trimmed
    ? null
    : search.error
      ? t`搜索失败，请稍后重试`
      : search.loading && rows.length === 0
        ? t`正在搜索…`
        : rows.length === 0
          ? indexBuilding
            ? t`正在补齐正文索引…`
            : index?.degraded
              ? t`部分索引不可用，暂未找到匹配的会话`
              : t`暂无匹配的会话`
          : null;

  const footHasInfo = Boolean(indexNote);

  const inputNode = (
    <Input
      ref={inputRef}
      className="search-input is-seamless"
      value={query}
      autoFocus
      spellCheck={false}
      placeholder={t`搜索所有会话的标题和内容…`}
      role="combobox"
      aria-expanded
      aria-controls={listId}
      aria-autocomplete="list"
      aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
      onChange={(event) => {
        setQuery(event.target.value);
        setActive(0);
      }}
      onKeyDown={onInputKeyDown}
    />
  );
  const clearNode = query ? (
    <button
      type="button"
      className="btn-icon is-compact search-clear"
      aria-label={t`清空搜索`}
      onClick={() => {
        setQuery('');
        setActive(0);
        inputRef.current?.focus();
      }}
    >
      <XIcon size={14} />
    </button>
  ) : null;

  if (!visible) return null;

  return (
    <Dialog
      label={t`搜索会话`}
      // The phone palette owns its `mobileSearch` history entry (App.tsx);
      // a shared overlay guard on top would need two back presses to close it.
      backGuard={false}
      scrimClassName={phone ? `search-scrim search-scrim-phone${closing ? ' is-closing' : ''}` : 'search-scrim'}
      className={`search-dialog${phone ? ' search-dialog-phone' : ''}${tabFocus ? ' is-tab-focus' : ''}`}
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key === 'Tab') setTabFocus(true);
      }}
      onPointerDown={() => setTabFocus(false)}
    >
      <div className="search-head">
        {phone ? (
          <>
            {/* Same way out as every pushed phone page; the system back
                gesture pops the palette's history guard. */}
            <button type="button" className="search-back-phone" aria-label={t`返回`} onClick={onClose}>
              <ChevronLeftIcon size={22} />
            </button>
            <div className="search-field">
              <SearchIcon size={18} className="search-field-icon" />
              {inputNode}
              {clearNode}
            </div>
          </>
        ) : (
          <>
            <SearchIcon size={17} className="search-head-icon" />
            {inputNode}
            {clearNode}
            {!query && (
              <>
                <span className="search-esc-hint">
                  <Kbd>Esc</Kbd>
                </span>
                {/* A narrow pointer-driven window has no Escape key either;
                    the same corner gets a close button. */}
                <button
                  type="button"
                  className="btn-icon is-compact search-clear search-close-mobile"
                  aria-label={t`关闭搜索`}
                  onClick={onClose}
                >
                  <XIcon size={14} />
                </button>
              </>
            )}
          </>
        )}
      </div>

      <div className="search-body hm-scroll-reserve">
        {!trimmed && <div className="search-section-label">{visibleSessions.length > 0 ? t`最近会话` : t`会话`}</div>}
        <div id={listId} role="listbox" aria-label={trimmed ? t`搜索结果` : t`最近会话`}>
          {rows.map((row, index) => {
            const project = projectName(row.session.projectId, row.session.projectPath, projects);
            return (
              <button
                key={row.key}
                ref={(node) => {
                  rowRefs.current[index] = node;
                }}
                id={`${listId}-${index}`}
                type="button"
                role="option"
                aria-selected={index === active}
                className={`search-row${trimmed ? '' : ' is-compact'}${index === active ? ' active' : ''}`}
                onMouseMove={() => {
                  if (active !== index) setActive(index);
                }}
                onClick={() => openRow(row)}
              >
                {!trimmed && (
                  <span className="search-row-icon">
                    <MessageIcon size={16} />
                  </span>
                )}
                <span className="search-row-head">
                  <span className="search-row-title">
                    <Highlighted text={row.session.title} ranges={row.titleRanges} />
                  </span>
                  <span className="search-row-project">{project}</span>
                </span>
                {row.snippet && (
                  <span className="search-row-snippet">
                    <Highlighted text={row.snippet} ranges={row.snippetRanges} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {trimmed && search.result?.truncated && (
          <button type="button" className="search-more" disabled={search.loadingMore} onClick={search.loadMore}>
            {search.loadingMore ? t`正在加载…` : t`显示更多`}
          </button>
        )}
        {status && <div className="search-empty">{status}</div>}
        {!trimmed && rows.length === 0 && <div className="search-empty">{t`暂无会话`}</div>}
      </div>

      <div className={`search-foot${footHasInfo ? '' : ' search-foot-empty'}`}>
        <span className="search-hint">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> {t`选择`}
        </span>
        <span className="search-hint">
          <Kbd>↵</Kbd> {t`打开`}
        </span>
        <span className="search-foot-spacer" />
        {indexNote && <span className="search-index-note">{indexNote}</span>}
      </div>
    </Dialog>
  );
}

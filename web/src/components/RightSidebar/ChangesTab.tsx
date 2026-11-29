import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import type {
  GitDiff,
  GitStatus,
  SubagentInfo,
  TurnChangeStatus,
  TurnDiffHunk,
  TurnFileDiff,
  TurnInfo,
} from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { errorText } from '../../i18n/server-errors';
import { Columns2Icon, FileDiffIcon, GitBranchIcon, RefreshIcon, Rows2Icon, WrapTextIcon } from '../Icons';
import { Button } from '../ui/Button';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Tip } from '../ui/Tooltip';
import { TipGroup, TipItem } from '../ui/TooltipGroup';
import { binaryPatch, diffRows, parsePatch, patchStats, splitRows, type SplitCell } from '../diff-rows';

function changeLetter(status: TurnChangeStatus | string): string {
  const code = status.trim().charAt(0).toUpperCase();
  return code || 'M';
}

function turnLabel(turns: TurnInfo[], turnId: string): string {
  const index = turns.findIndex((turn) => turn.id === turnId);
  return index >= 0 ? t`第 ${index + 1} 轮` : t`本轮`;
}

/** The launched agent the panel is showing, if it belongs to this turn. */
function subagentOf(turn: TurnInfo | undefined, agentId: string | null) {
  if (!turn || !agentId) return undefined;
  return turn.changes?.subagents?.find((sub) => sub.agentId === agentId);
}

function fileValue(turnId: string, agentId: string | null, path: string): string {
  return `${turnId}\u0000${agentId ?? ''}\u0000${path}`;
}

function readFileValue(value: string): { turnId: string; agentId: string | null; path: string } | null {
  const [turnId, agent, ...rest] = value.split('\u0000');
  const path = rest.join('\u0000');
  if (!turnId || !path) return null;
  return { turnId, agentId: agent || null, path };
}

function markOf(kind: SplitCell['kind']): string {
  return kind === 'add' ? '+' : kind === 'del' ? '-' : '';
}

function DiffCell({ cell }: { cell: SplitCell | null }) {
  if (!cell) return <span className="diff-cell diff-empty" aria-hidden="true" />;
  return (
    <span className={`diff-cell diff-${cell.kind}`}>
      <span className="diff-no">{cell.no}</span>
      <span className="diff-mark">{markOf(cell.kind)}</span>
      <span className="diff-text">{cell.text || ' '}</span>
    </span>
  );
}

/** One file's hunks as single-column or side-by-side diff rows. */
function DiffBody({ hunks, split, wrap }: { hunks: TurnDiffHunk[]; split: boolean; wrap: boolean }) {
  const rows = useMemo(() => diffRows(hunks), [hunks]);
  const paired = useMemo(() => (split ? splitRows(rows) : []), [rows, split]);
  if (rows.length === 0) {
    return <div className="empty-hint">{t`暂无可显示的 diff`}</div>;
  }
  if (split) {
    return (
      <div className={`diff-body diff-split${wrap ? ' wrap' : ''}`}>
        {paired.map((row, index) =>
          row.kind === 'gap' ? (
            <div className="diff-gap" key={index} />
          ) : (
            <div className="diff-pair" key={index}>
              <DiffCell cell={row.left} />
              <DiffCell cell={row.right} />
            </div>
          ),
        )}
      </div>
    );
  }
  return (
    <div className={`diff-body diff-unified${wrap ? ' wrap' : ''}`}>
      {rows.map((row, index) =>
        row.kind === 'gap' ? (
          <div className="diff-gap" key={index} />
        ) : (
          <div className={`diff-line diff-${row.kind}`} key={index}>
            <span className="diff-no">{row.oldNo ?? ''}</span>
            <span className="diff-no">{row.newNo ?? ''}</span>
            <span className="diff-mark">{markOf(row.kind)}</span>
            <span className="diff-text">{row.text || ' '}</span>
          </div>
        ),
      )}
    </div>
  );
}

function LayoutTools({
  split,
  wrap,
  onSplit,
  onWrap,
}: {
  split: boolean;
  wrap: boolean;
  onSplit: () => void;
  onWrap: () => void;
}) {
  const splitLabel = split ? t`切换为单栏对比` : t`切换为左右对比`;
  const wrapLabel = wrap ? t`关闭自动换行` : t`自动换行`;
  return (
    <div className="diff-tools">
      <TipGroup>
        <TipItem text={splitLabel} side="bottom">
          <button type="button" className="diff-tool" aria-pressed={split} aria-label={splitLabel} onClick={onSplit}>
            {split ? <Columns2Icon size={13} /> : <Rows2Icon size={13} />}
          </button>
        </TipItem>
        <TipItem text={wrapLabel} side="bottom">
          <button type="button" className="diff-tool" aria-pressed={wrap} aria-label={wrapLabel} onClick={onWrap}>
            <WrapTextIcon size={13} />
          </button>
        </TipItem>
      </TipGroup>
    </div>
  );
}

interface TurnFileValue {
  value: string;
  path: string;
  turnId: string;
  agentId: string | null;
}

interface TurnFileGroup {
  key: string;
  label: string;
  files: TurnFileValue[];
}

interface ChangesTabProps {
  cwd: string | null;
  sessionId: string | null;
  turns: TurnInfo[];
  turnsLoaded: boolean;
  agents: SubagentInfo[];
  focusTurnId?: string;
  focusAgentId?: string;
  focusFile?: string;
  focusNonce?: number;
}

/**
 * Review, not editing: one turn's recorded edits, or the working tree, read
 * one file at a time. The file dropdown names every candidate; the two
 * controls switch the layout and wrapping. Nothing here stages or discards.
 */
export function ChangesTab({
  cwd,
  sessionId,
  turns,
  turnsLoaded,
  agents,
  focusTurnId,
  focusAgentId,
  focusFile,
  focusNonce,
}: ChangesTabProps) {
  const [source, setSource] = useState<'turn' | 'workspace'>('turn');
  const [turnId, setTurnId] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [turnFile, setTurnFile] = useState<string | null>(null);
  const [turnDiff, setTurnDiff] = useState<TurnFileDiff | null>(null);
  const [turnLoading, setTurnLoading] = useState(false);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  const [status, setStatus] = useState<GitStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [wsFile, setWsFile] = useState<string | null>(null);
  const [wsDiff, setWsDiff] = useState<GitDiff | null>(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);

  const [split, setSplit] = useState(false);
  const [wrap, setWrap] = useState(true);

  const sourceTouched = useRef(false);
  const statusRequest = useRef(0);
  const lastFocus = useRef(0);
  const previousSession = useRef(sessionId);

  const changeTurns = useMemo(
    () => turns.filter((turn) => turn.changes && (turn.changes.total > 0 || (turn.changes.subagents?.length ?? 0) > 0)),
    [turns],
  );
  const turnsKey = useMemo(
    () =>
      changeTurns
        .map(
          (turn) =>
            `${turn.id}:${turn.changes?.total ?? 0}:${turn.changes?.additions ?? 0}:${
              turn.changes?.deletions ?? 0
            }:${turn.changes?.subagents?.length ?? 0}`,
        )
        .join('|'),
    [changeTurns],
  );
  const turnGroups = useMemo<TurnFileGroup[]>(() => {
    const groups: TurnFileGroup[] = [];
    for (const turn of changeTurns.slice().reverse()) {
      const files = turn.changes?.files ?? [];
      if (files.length > 0) {
        groups.push({
          key: `turn:${turn.id}`,
          label: turnLabel(turns, turn.id),
          files: files.map((file) => ({
            value: fileValue(turn.id, null, file.path),
            path: file.path,
            turnId: turn.id,
            agentId: null,
          })),
        });
      }
      for (const sub of turn.changes?.subagents ?? []) {
        if (sub.files.length === 0) continue;
        const description = agents.find((agent) => agent.agentId === sub.agentId)?.description;
        groups.push({
          key: `sub:${turn.id}:${sub.agentId}`,
          label: `${turnLabel(turns, turn.id)} · ${description ?? t`子代理`}`,
          files: sub.files.map((file) => ({
            value: fileValue(turn.id, sub.agentId, file.path),
            path: file.path,
            turnId: turn.id,
            agentId: sub.agentId,
          })),
        });
      }
    }
    return groups;
  }, [changeTurns, turns, agents]);

  const loadStatus = useCallback(async () => {
    if (!cwd) return;
    // Switching project or session must not let a slow `git status` land in
    // the new panel's state.
    const request = statusRequest.current + 1;
    statusRequest.current = request;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const next = await api.gitStatus(cwd);
      if (statusRequest.current !== request) return;
      setStatus(next);
    } catch (err) {
      if (statusRequest.current !== request) return;
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      if (statusRequest.current === request) setStatusLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    statusRequest.current += 1;
    setStatus(null);
    setStatusError(null);
    setStatusLoading(false);
    setWsFile(null);
    if (cwd) void loadStatus();
  }, [cwd, loadStatus]);

  useEffect(() => {
    if (previousSession.current === sessionId) return;
    previousSession.current = sessionId;
    // The panel survives a session switch; every choice that named a turn or
    // file in the old session has to go with it.
    sourceTouched.current = false;
    lastFocus.current = 0;
    setSource('turn');
    setTurnId(null);
    setAgentId(null);
    setTurnFile(null);
    setTurnDiff(null);
    setWsFile(null);
    if (cwd) void loadStatus();
  }, [sessionId]);

  // A card or another panel asks for one turn; the request is an event, so it
  // is keyed by nonce and applied once. It shares this effect with the latest
  // fallback: a freshly opened panel settles both in the same commit, and a
  // separate fallback effect would read the stale turn and win with the latest
  // one instead of the requested turn.
  useEffect(() => {
    if (focusNonce !== undefined && focusTurnId !== undefined && lastFocus.current !== focusNonce) {
      // Wait for this session's turns before consuming the request: an intent
      // left over from another session must not pick its agent in this one.
      if (!turnsLoaded) return;
      const owner = turns.find((turn) => turn.id === focusTurnId);
      if (!owner) return;
      lastFocus.current = focusNonce;
      sourceTouched.current = true;
      setSource('turn');
      setTurnId(focusTurnId);
      setAgentId(
        focusAgentId && owner.changes?.subagents?.some((sub) => sub.agentId === focusAgentId) ? focusAgentId : null,
      );
      setTurnFile(focusFile ?? null);
      return;
    }
    // Until the transcript lands the panel cannot tell "no changes" from "not
    // loaded yet"; afterwards it follows the data unless the reader chose.
    if (sourceTouched.current || !turnsLoaded) return;
    if (source !== 'turn') {
      setSource(changeTurns.length > 0 ? 'turn' : 'workspace');
      return;
    }
    if (!turnId || !changeTurns.some((turn) => turn.id === turnId)) {
      const next = changeTurns[changeTurns.length - 1]?.id ?? null;
      if (next !== turnId) setTurnId(next);
      return;
    }
    const turn = changeTurns.find((candidate) => candidate.id === turnId);
    if (!turn) return;
    if (agentId && !subagentOf(turn, agentId)) {
      setAgentId(null);
      return;
    }
    const files = agentId ? (subagentOf(turn, agentId)?.files ?? []) : (turn.changes?.files ?? []);
    if (turnFile && files.some((file) => file.path === turnFile)) return;
    if (files.length > 0) {
      setTurnFile(files[0]!.path);
      return;
    }
    // A turn can record only subagent edits; the dropdown then starts in the
    // first launched agent that changed something.
    if (!agentId) {
      const nextSub = turn.changes?.subagents?.find((sub) => sub.files.length > 0);
      if (nextSub) {
        setAgentId(nextSub.agentId);
        setTurnFile(nextSub.files[0]!.path);
      } else if (turnFile !== null) {
        setTurnFile(null);
      }
    }
  }, [
    focusNonce,
    focusTurnId,
    focusAgentId,
    focusFile,
    source,
    turnId,
    agentId,
    turnFile,
    turnsKey,
    turnsLoaded,
    turns,
    changeTurns,
  ]);

  useEffect(() => {
    if (source !== 'turn' || !sessionId || !turnId || !turnFile) {
      setTurnDiff(null);
      return;
    }
    let cancelled = false;
    setTurnLoading(true);
    setTurnError(null);
    void api
      .turnDiff(sessionId, turnId, turnFile, agentId ?? undefined)
      .then((diff) => {
        if (!cancelled) setTurnDiff(diff);
      })
      .catch((err) => {
        if (cancelled) return;
        setTurnDiff(null);
        setTurnError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setTurnLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [source, sessionId, turnId, agentId, turnFile, refresh]);

  useEffect(() => {
    if (source !== 'workspace' || !status) return;
    if (wsFile && status.files.some((file) => file.path === wsFile)) return;
    setWsFile(status.files[0]?.path ?? null);
  }, [source, status, wsFile]);

  useEffect(() => {
    if (source !== 'workspace' || !wsFile || !cwd) {
      setWsDiff(null);
      return;
    }
    let cancelled = false;
    setWsLoading(true);
    setWsError(null);
    void api
      .gitDiff(cwd, wsFile)
      .then((diff) => {
        if (!cancelled) setWsDiff(diff);
      })
      .catch((err) => {
        if (cancelled) return;
        setWsDiff(null);
        setWsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setWsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [source, cwd, wsFile, refresh]);

  const wsHunks = useMemo(() => (wsDiff?.diff ? parsePatch(wsDiff.diff) : []), [wsDiff]);
  const wsStats = useMemo(() => patchStats(wsHunks), [wsHunks]);

  // The panel can be open while the turn is still writing. Re-read the working
  // tree once the newest recorded turn ends, so the gap note compares fresh
  // data instead of whatever `git status` said when the panel mounted.
  const latestChange = changeTurns[changeTurns.length - 1];
  const latestEndedAt = latestChange?.endedAt ?? null;
  useEffect(() => {
    if (cwd && latestEndedAt) void loadStatus();
  }, [cwd, latestChange?.id, latestEndedAt, loadStatus]);

  if (!cwd) {
    return (
      <div className="rsb-placeholder">
        <FileDiffIcon size={22} />
        <span>{t`先选择一个项目`}</span>
      </div>
    );
  }

  const currentTurn = changeTurns.find((turn) => turn.id === turnId);
  const currentSub = subagentOf(currentTurn, agentId);
  const currentFiles = agentId ? (currentSub?.files ?? []) : (currentTurn?.changes?.files ?? []);
  const currentFile = currentFiles.find((file) => file.path === turnFile);
  const selectedValue = turnId && turnFile ? fileValue(turnId, agentId, turnFile) : '';

  // Shell and MCP calls leave no structured patch, so this turn's record cannot
  // name every file they touched. The working tree can show what the record
  // does not explain — but only for the newest turn, and only while at least
  // one of its recorded files is still uncommitted: otherwise the tree has
  // moved past this turn and every later edit would look like a gap. A turn
  // that ran no such tool has nothing to explain either, so both conditions
  // keep the note off ordinary turns.
  const recordedPaths = new Set<string>();
  for (const file of currentTurn?.changes?.files ?? []) recordedPaths.add(file.path);
  for (const sub of currentTurn?.changes?.subagents ?? []) {
    for (const file of sub.files) recordedPaths.add(file.path);
  }
  const statusPaths = new Set(status?.files.map((file) => file.path) ?? []);
  const isLatestChangeTurn = turnId !== null && turnId === changeTurns[changeTurns.length - 1]?.id;
  const turnStillDirty = [...recordedPaths].some((path) => statusPaths.has(path));
  const unexplained =
    isLatestChangeTurn && status?.isRepo && turnStillDirty
      ? status.files.map((file) => file.path).filter((path) => !recordedPaths.has(path))
      : [];
  const showGap = (currentTurn?.changes?.partial?.includes('opaque-tool') ?? false) && unexplained.length > 0;

  const selectFile = (value: string) => {
    const next = readFileValue(value);
    if (!next) return;
    setTurnId(next.turnId);
    setAgentId(next.agentId);
    setTurnFile(next.path);
  };

  const refreshDiff = () => {
    setRefresh((value) => value + 1);
    if (source === 'workspace') void loadStatus();
  };

  return (
    <div className="rsb-pane changes-pane">
      <div className="changes-head review-head">
        <SegmentedTabs
          small
          label={t`变更来源`}
          value={source}
          onChange={(next) => {
            sourceTouched.current = true;
            setSource(next);
          }}
          items={[
            {
              id: 'turn',
              label: (
                <>
                  {t`本轮`}
                  <span className="review-count">{changeTurns.length}</span>
                </>
              ),
            },
            {
              id: 'workspace',
              label: (
                <>
                  {t`工作区`}
                  <span className="review-count">{status?.files.length ?? 0}</span>
                </>
              ),
            },
          ]}
        />
        {source === 'workspace' && status?.branch && (
          <span className="changes-branch">
            <GitBranchIcon size={12} />
            {status.branch}
          </span>
        )}
        <Tip text={t`刷新`}>
          <button className="btn-icon" onClick={refreshDiff} aria-label={t`刷新`}>
            <RefreshIcon size={14} />
          </button>
        </Tip>
      </div>

      {source === 'turn' ? (
        <>
          <div className="diff-toolbar">
            <select
              className="diff-select"
              value={selectedValue}
              onChange={(event) => selectFile(event.target.value)}
              disabled={turnGroups.length === 0}
              aria-label={t`选择文件`}
            >
              {turnGroups.length === 0 && <option value="">{t`没有文件改动`}</option>}
              {turnGroups.map((group) => (
                <optgroup key={group.key} label={group.label}>
                  {group.files.map((file) => (
                    <option key={file.value} value={file.value}>
                      {file.path}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <span className="change-stat">
              {turnDiff ? (
                <>
                  <span className="tc-add">+{turnDiff.additions}</span>{' '}
                  <span className="tc-del">−{turnDiff.deletions}</span>
                </>
              ) : currentFile?.binary ? (
                t`二进制`
              ) : currentFile ? (
                <>
                  <span className="tc-add">+{currentFile.additions}</span>{' '}
                  <span className="tc-del">−{currentFile.deletions}</span>
                </>
              ) : null}
            </span>
            <LayoutTools
              split={split}
              wrap={wrap}
              onSplit={() => setSplit((value) => !value)}
              onWrap={() => setWrap((value) => !value)}
            />
          </div>
          {showGap && (
            <div className="changes-gap">
              <span>{t`本轮调用过 shell 或 MCP 工具，工作区另有 ${unexplained.length} 个文件不在本轮记录中`}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  sourceTouched.current = true;
                  setSource('workspace');
                  setWsFile(unexplained[0] ?? null);
                }}
              >
                {t`查看工作区`}
              </Button>
            </div>
          )}
          <div className={`diff-wrap${wrap ? ' wrap' : ''}`}>
            {turnLoading && (
              <div className="rsb-placeholder">
                <span className="spinner dark" />
              </div>
            )}
            {!turnLoading && turnError && <div className="rsb-error">{turnError}</div>}
            {!turnLoading && !turnError && turnDiff && (
              <>
                {turnDiff.binary ? (
                  <div className="empty-hint">{t`二进制文件，暂不显示内容`}</div>
                ) : (
                  <div className="diff-scroll hm-scroll-reserve">
                    <DiffBody hunks={turnDiff.hunks} split={split} wrap={wrap} />
                  </div>
                )}
                {turnDiff.truncated && <div className="diff-note">{t`diff 过大，已截断`}</div>}
              </>
            )}
            {!turnLoading && !turnError && !turnDiff && (
              <div className="empty-hint">{turnFile ? t`暂无可显示的 diff` : t`选择一个文件查看 diff`}</div>
            )}
          </div>
        </>
      ) : (
        <>
          {statusError && <div className="rsb-error">{statusError}</div>}
          {statusLoading && !status && (
            <div className="rsb-placeholder">
              <span className="spinner dark" />
            </div>
          )}
          {status && !status.isRepo && (
            <div className="rsb-placeholder small">
              <FileDiffIcon size={22} />
              <span>{t`当前项目不是 git 仓库`}</span>
              <Tip text={status.detail} side="top" wide>
                <span className="rsb-placeholder-sub">
                  {status.error ? errorText(status.code, status.error, status.detail) : null}
                </span>
              </Tip>
            </div>
          )}
          {status && status.isRepo && status.files.length === 0 && (
            <div className="rsb-placeholder small">
              <span>{t`工作区干净，没有未提交的变更`}</span>
            </div>
          )}
          {status && status.isRepo && status.files.length > 0 && (
            <>
              <div className="diff-toolbar">
                <select
                  className="diff-select"
                  value={wsFile ?? ''}
                  onChange={(event) => setWsFile(event.target.value)}
                  aria-label={t`选择文件`}
                >
                  {status.files.map((file) => (
                    <option key={`${file.staged}:${file.path}`} value={file.path}>
                      {`${changeLetter(file.status)}  ${file.path}`}
                    </option>
                  ))}
                </select>
                <span className="change-stat">
                  {wsStats.additions > 0 || wsStats.deletions > 0 ? (
                    <>
                      <span className="tc-add">+{wsStats.additions}</span>{' '}
                      <span className="tc-del">−{wsStats.deletions}</span>
                    </>
                  ) : null}
                </span>
                <LayoutTools
                  split={split}
                  wrap={wrap}
                  onSplit={() => setSplit((value) => !value)}
                  onWrap={() => setWrap((value) => !value)}
                />
              </div>
              <div className={`diff-wrap${wrap ? ' wrap' : ''}`}>
                {wsLoading && (
                  <div className="rsb-placeholder">
                    <span className="spinner dark" />
                  </div>
                )}
                {!wsLoading && wsError && <div className="rsb-error">{wsError}</div>}
                {!wsLoading && !wsError && wsDiff && (
                  <>
                    {wsDiff.error ? (
                      <div className="rsb-error">{wsDiff.error}</div>
                    ) : binaryPatch(wsDiff.diff) ? (
                      <div className="empty-hint">{t`二进制文件，暂不显示内容`}</div>
                    ) : wsHunks.length > 0 ? (
                      <div className="diff-scroll hm-scroll-reserve">
                        <DiffBody hunks={wsHunks} split={split} wrap={wrap} />
                      </div>
                    ) : wsDiff.diff ? (
                      <div className="diff-scroll hm-scroll-reserve">
                        <pre className="diff-raw">{wsDiff.diff}</pre>
                      </div>
                    ) : (
                      <div className="empty-hint">{t`暂无可显示的 diff`}</div>
                    )}
                    {wsDiff.truncated && <div className="diff-note">{t`已截断`}</div>}
                  </>
                )}
                {!wsLoading && !wsError && !wsDiff && <div className="empty-hint">{t`选择一个文件查看 diff`}</div>}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DiagnosticsStatus,
  LogLevelSource,
  ServerLogEntry,
  ServerLogLevel,
  ServerLogSource,
} from '@hermit/protocol';
import {
  ApiError,
  UnauthorizedError,
  exportDiagnostics,
  getDiagnosticsLogs,
  getDiagnosticsStatus,
  setLogLevel,
} from '../../api';
import { desktopBridge } from '../../desktop';
import { getLocale } from '../../i18n/core';
import { errorText } from '../../i18n/server-errors';
import { isMobileApp } from '../../mobile';
import { serverNowMs, serverTimeZone } from '../../state/serverClock';
import { listJoin } from '../../utils/list-join';
import { LockIcon, RefreshIcon, WarningIcon } from '../Icons';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Select } from '../ui/Select';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

interface Props {
  onToast: ToastNotify;
}

type LogLevelFilter = 'all' | ServerLogLevel;

const LOG_REFRESH_INTERVAL_MS = 3000;
const FILTER_DEBOUNCE_MS = 300;

const logTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatLogTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const locale = getLocale();
  const zone = serverTimeZone();
  const key = `${locale}|${zone}`;
  let formatter = logTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    logTimeFormatters.set(key, formatter);
  }
  return formatter.format(date);
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function sourceLabel(source: LogLevelSource): string {
  if (source === 'env') return t`环境变量`;
  if (source === 'file') return t`配置文件`;
  return t`默认`;
}

function entryModule(entry: ServerLogEntry): string {
  const module = entry.bindings.module;
  return typeof module === 'string' && module ? module : '—';
}

/** The first run / session / connection id, shortened for the row. */
function compactEntryId(entry: ServerLogEntry): string | null {
  for (const key of ['runId', 'sessionId', 'connectionId'] as const) {
    const value = entry.bindings[key];
    if (typeof value === 'string' && value) return value.slice(0, 8);
  }
  return null;
}

/** Stable across refreshes so an expanded row stays open; duplicates get an ordinal. */
function entryKey(entry: ServerLogEntry, seen: Map<string, number>): string {
  const base = `${entry.source ?? 'server'}|${entry.ts}|${entry.level}|${entry.msg}|${JSON.stringify(entry.bindings)}|${JSON.stringify(entry.data ?? null)}`;
  const ordinal = (seen.get(base) ?? 0) + 1;
  seen.set(base, ordinal);
  return `${base}#${ordinal}`;
}

/**
 * Settings → diagnostics: the temporary diagnostic log switch, a read-only log
 * viewer over the three sources, and the local export / log directory exits.
 *
 * Reading status and logs is open to every signed-in device; changing the
 * level and exporting are owner-only (`canControl`), so other devices get a
 * read-only view with the control and export actions hidden.
 */
export function DiagnosticsSection({ onToast }: Props) {
  const [status, setStatus] = useState<DiagnosticsStatus | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [clockMs, setClockMs] = useState(() => serverNowMs());
  const [exporting, setExporting] = useState(false);

  const [source, setSource] = useState<ServerLogSource>('server');
  const [level, setLevel] = useState<LogLevelFilter>('all');
  const [filterText, setFilterText] = useState('');
  const [filterId, setFilterId] = useState('');
  const [entries, setEntries] = useState<ServerLogEntry[]>([]);
  const [logsLoaded, setLogsLoaded] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const requestSeq = useRef(0);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getDiagnosticsStatus();
      setStatus(next);
      setStatusFailed(false);
    } catch {
      setStatus(null);
      setStatusFailed(true);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const override = status?.logLevel.override ?? null;
  const overrideExpiresAt = override?.expiresAt ?? null;

  // The countdown runs locally once per second; when it reaches the server's
  // expiresAt, ask the server again so the switch falls back to the baseline.
  useEffect(() => {
    if (!overrideExpiresAt) return;
    const tick = () => {
      const now = serverNowMs();
      setClockMs(now);
      const expires = Date.parse(overrideExpiresAt);
      if (Number.isFinite(expires) && now >= expires) void refreshStatus();
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [overrideExpiresAt, refreshStatus]);

  const expiresAtMs = overrideExpiresAt ? Date.parse(overrideExpiresAt) : Number.NaN;
  const remainingMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - clockMs) : 0;
  const canControl = status?.canControl === true;
  const desktopUnavailable = status !== null && !status.sources.desktop;
  const canOpenLogDir = typeof desktopBridge?.openLogDirectory === 'function';
  const hideExport = isMobileApp();

  const moduleEntries = status ? Object.entries(status.logLevel.effective.modules) : [];
  const moduleSummary = moduleEntries.length
    ? listJoin(moduleEntries.map(([scope, value]) => `${scope}=${value}`))
    : null;
  const statusLine = override
    ? t`临时诊断模式：剩余 ${formatCountdown(remainingMs)}`
    : status
      ? t`基线：${status.logLevel.base.default}（${sourceLabel(status.logLevel.base.source)}）`
      : t`正在加载…`;

  const toggleDiagnostic = async () => {
    if (statusBusy || !status) return;
    setStatusBusy(true);
    try {
      const next = await setLogLevel({ mode: override ? 'base' : 'diagnostic' });
      // The new override carries a fresh expiresAt; reset the clock before
      // rendering it so the first frame does not show an extra second.
      setClockMs(serverNowMs());
      setStatus(next);
      setStatusFailed(false);
    } catch (error) {
      onToast(error instanceof Error && error.message ? error.message : t`操作失败`, { tone: 'error' });
    } finally {
      setStatusBusy(false);
    }
  };

  useEffect(() => {
    const handle = window.setTimeout(() => setFilterId(filterText.trim()), FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [filterText]);

  const fetchLogs = useCallback(async (query: { source: ServerLogSource; level: LogLevelFilter; id: string }) => {
    const seq = ++requestSeq.current;
    try {
      const response = await getDiagnosticsLogs({
        source: query.source,
        ...(query.level !== 'all' ? { level: query.level } : {}),
        ...(query.id ? { id: query.id } : {}),
      });
      if (seq !== requestSeq.current) return;
      setEntries(response.entries);
      setLogsLoaded(true);
    } catch {
      if (seq !== requestSeq.current) return;
      // Polling failures stay silent: keep the last rows on screen.
      setLogsLoaded(true);
    }
  }, []);

  useEffect(() => {
    requestSeq.current += 1;
    setEntries([]);
    setLogsLoaded(false);
    void fetchLogs({ source, level, id: filterId });
  }, [source, level, filterId, fetchLogs]);

  // Poll only while this section is mounted and the page is visible; the
  // cleanup stops the timer when the user switches tabs or hides the page.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchLogs({ source, level, id: filterId });
    };
    const timer = window.setInterval(refresh, LOG_REFRESH_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [source, level, filterId, fetchLogs]);

  useEffect(() => {
    if (desktopUnavailable && source === 'desktop') setSource('server');
  }, [desktopUnavailable, source]);

  const toggleExpanded = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const { blob, filename } = await exportDiagnostics();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (error instanceof ApiError) onToast(error.message, { tone: 'error' });
      else if (error instanceof UnauthorizedError) {
        onToast(errorText('unauthorized', t`导出诊断包失败`), { tone: 'error' });
      } else onToast(t`导出诊断包失败`, { tone: 'error' });
    } finally {
      setExporting(false);
    }
  };

  const handleOpenLogDirectory = async () => {
    const opener = desktopBridge?.openLogDirectory;
    if (!opener) return;
    try {
      const opened = await opener();
      if (!opened) onToast(t`无法打开日志目录`, { tone: 'error' });
    } catch {
      onToast(t`无法打开日志目录`, { tone: 'error' });
    }
  };

  const sourceItems = [
    { id: 'server' as const, label: t`服务端` },
    { id: 'client' as const, label: t`客户端` },
    {
      id: 'desktop' as const,
      label: t`桌面壳`,
      disabled: desktopUnavailable,
      tip: desktopUnavailable ? t`桌面壳日志不可用：还没有桌面壳日志文件` : undefined,
    },
  ];
  const levelOptions = [
    { value: 'all', label: t`全部` },
    { value: 'debug', label: 'debug' },
    { value: 'info', label: 'info' },
    { value: 'warn', label: 'warn' },
    { value: 'error', label: 'error' },
  ];

  const seenKeys = new Map<string, number>();
  const rows = entries.map((entry) => {
    const key = entryKey(entry, seenKeys);
    const isOpen = expanded.has(key);
    const compactId = compactEntryId(entry);
    return (
      <div className="diagnostics-log-item" key={key}>
        <button
          type="button"
          className="diagnostics-log-row"
          aria-expanded={isOpen}
          onClick={() => toggleExpanded(key)}
        >
          <span className="diagnostics-log-time">{formatLogTime(entry.ts)}</span>
          <span className={`diagnostics-log-level is-${entry.level}`}>{entry.level}</span>
          <span className="diagnostics-log-module">{entryModule(entry)}</span>
          <span className="diagnostics-log-msg">{entry.msg}</span>
          {compactId && <span className="diagnostics-log-id">{compactId}</span>}
        </button>
        {isOpen && (
          <pre className="diagnostics-log-detail">
            {JSON.stringify({ bindings: entry.bindings, data: entry.data ?? null }, null, 2)}
          </pre>
        )}
      </div>
    );
  });

  return (
    <div className="settings-section diagnostics-section">
      <header className="settings-section-head">
        <h2>{t`诊断`}</h2>
        <p>{t`查看日志、临时开启详细日志，或导出诊断包。`}</p>
      </header>

      <h3 className="settings-subhead">{t`诊断日志`}</h3>
      {statusFailed && (
        <div className="settings-hint warning" role="status">
          <WarningIcon size={14} />
          <span>{t`诊断功能不可用，当前服务端可能不支持诊断设置。`}</span>
        </div>
      )}
      {!statusFailed && (
        <div className="settings-card">
          <div className="settings-row settings-stacked-row">
            <div className="settings-row-label">
              <div data-testid="diagnostics-status">{statusLine}</div>
              {moduleSummary && <p>{t`模块：${moduleSummary}`}</p>}
              <p>{t`桌面壳日志级别由启动环境决定，不随此开关变化。`}</p>
            </div>
            {canControl && (
              <Button
                variant={override ? 'ghost' : 'primary'}
                size="sm"
                disabled={statusBusy}
                onClick={() => void toggleDiagnostic()}
              >
                {override ? t`停止诊断日志` : t`开启诊断日志`}
              </Button>
            )}
          </div>
          {canControl && (
            <div className="settings-row">
              <div className="settings-row-label">
                <p>{t`开启后 15 分钟自动恢复，记录连接、控制动作与客户端错误，不记录消息正文。`}</p>
              </div>
            </div>
          )}
        </div>
      )}
      {status && !canControl && (
        <div className="settings-hint" role="status">
          <LockIcon size={14} />
          <span>{t`仅运行 Hermit 的本机所有者可操作`}</span>
        </div>
      )}

      <h3 className="settings-subhead">{t`日志`}</h3>
      <div className="settings-card diagnostics-log-card">
        <div className="diagnostics-toolbar">
          <SegmentedTabs<ServerLogSource>
            items={sourceItems}
            value={source}
            onChange={setSource}
            label={t`日志来源`}
            small
          />
          <div className="diagnostics-filters">
            <Select
              value={level}
              options={levelOptions}
              onChange={(next) => setLevel(next as LogLevelFilter)}
              label={t`最低级别`}
            />
            <Input
              className="diagnostics-filter"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              placeholder={t`按会话、运行或连接 ID`}
              aria-label={t`按会话、运行或连接 ID`}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void fetchLogs({ source, level, id: filterId })}
              aria-label={t`刷新`}
            >
              <RefreshIcon size={14} />
              {t`刷新`}
            </Button>
          </div>
        </div>
        {entries.length === 0 ? (
          <div className="diagnostics-empty">{logsLoaded ? t`还没有匹配的日志` : t`正在加载…`}</div>
        ) : (
          <div className="diagnostics-log-list">{rows}</div>
        )}
      </div>

      <h3 className="settings-subhead">{t`导出与目录`}</h3>
      <div className="settings-card">
        {canControl && !hideExport && (
          <div className="settings-row">
            <div className="settings-row-label">
              <div>{t`导出诊断包`}</div>
              <p>{t`下载已脱敏的日志压缩包，包含服务端、客户端与桌面壳日志。`}</p>
            </div>
            <Button variant="ghost" size="sm" disabled={exporting} onClick={() => void handleExport()}>
              {exporting ? t`正在导出…` : t`导出诊断包`}
            </Button>
          </div>
        )}
        {(status?.logDir || canOpenLogDir) && (
          <div className="settings-row">
            <div className="settings-row-label">
              <div>{t`日志目录`}</div>
              {status?.logDir && <p className="diagnostics-path">{status.logDir}</p>}
              {status?.logDir && (
                <p>{canOpenLogDir ? t`在文件管理器中打开日志目录。` : t`请在文件管理器中打开上面的日志目录。`}</p>
              )}
            </div>
            {canOpenLogDir && (
              <Button variant="ghost" size="sm" onClick={() => void handleOpenLogDirectory()}>
                {t`打开日志目录`}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

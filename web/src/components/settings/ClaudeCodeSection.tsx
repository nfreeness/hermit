import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeSettingsFile, ClaudeSettingsScope, ClaudeSettingsSnapshot, ProjectInfo } from '@hermit/protocol';
import { ApiError, api } from '../../api';
import { projectForPath } from '../../utils/projectPaths';
import { formatDateTime } from '../../utils/time';
import { useServerClock } from '../../state/serverClock';
import { CheckIcon, ChevronDown, FolderIcon, GlobeIcon, InfoIcon, RefreshIcon, WarningIcon, XIcon } from '../Icons';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { Notice } from '../ui/Notice';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';
import { Textarea } from '../ui/Textarea';
import { Toast } from '../ui/Toast';
import { Tip } from '../ui/Tooltip';
import { switchDefault, switchDefaultLabel, switchDefaultTip } from './switch-defaults';
import { t } from '@lingui/core/macro';
import { useLocale } from '../../i18n/LocaleProvider';
import {
  COMMON_KEYS,
  DEPRECATED_KEYS,
  ENV_GROUP_TEXT,
  FIELD_LABELS,
  FIELDS_BY_KEY,
  GROUPS,
  MANAGED_KEYS,
  SCOPES,
  VIEWS,
  type Field,
  type SettingsView,
} from './claude-code/schema';
import {
  EMPTY_PROVENANCE,
  EMPTY_SETTINGS,
  isPlainObject,
  isSwitchOn,
  labelFor,
  patchValue,
  readPath,
} from './claude-code/values';
import { LinesField, NumberField, SelectField, TextField } from './claude-code/fields';

/* -------------------------------- section ------------------------------- */

/**
 * A file that does not exist has no version, and the server compares that as
 * `null` — so "create this file" is refused if someone created it meanwhile.
 */
function rawVersionOf(file: ClaudeSettingsFile | null): string | null {
  return file?.exists ? (file.version ?? null) : null;
}

/** Local time without the year, which is noise for snapshots taken this session. */
function formatSnapshotTime(at: string): string {
  return formatDateTime(at) || at;
}

interface Props {
  /** Active sidebar project; the project picker starts here. */
  cwd?: string | null;
  /** Sidebar projects the project and local scopes can target. */
  projects?: ProjectInfo[];
  /** Bumped by the app when another client edits settings. */
  revision?: number;
}

export function ClaudeCodeSection({ cwd = null, projects = [], revision = 0 }: Props) {
  const { locale } = useLocale();
  // Re-render once `hello` brings the server's zone, so snapshot times do not
  // stay formatted in the browser's zone.
  useServerClock();
  const [scope, setScope] = useState<ClaudeSettingsScope>('user');
  /**
   * The project picked in the toolbar. Starts unset so the picker shows the
   * sidebar's active project; once the user chooses one it stays put even if
   * the sidebar selection moves.
   */
  const [pickedProject, setPickedProject] = useState<string | null>(null);
  const [view, setView] = useState<SettingsView>('common');
  const [snapshot, setSnapshot] = useState<ClaudeSettingsSnapshot | null>(null);
  /**
   * The target directory `snapshot` was read for. A failed switch must not let
   * the previous target's data render under the new picker selection.
   */
  const [snapshotCwd, setSnapshotCwd] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  /**
   * Whether the toast reports a problem. A refused write must not wear the same
   * check mark as a successful one — a conflict is exactly when the user needs
   * to notice that nothing was saved.
   */
  const [toastIsError, setToastIsError] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  /** Free-text filter over field labels, keys and descriptions. */
  const [query, setQuery] = useState('');
  const [rawOpen, setRawOpen] = useState(false);
  const [rawDraft, setRawDraft] = useState('');
  /** Snapshots Hermit took before its own writes, newest first. */
  const [history, setHistory] = useState<{ id: string; at: string; bytes: number }[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  /**
   * Version of the file at the moment the dialog opened. Re-reading while the
   * dialog is open must not silently adopt a newer version, or the save would
   * overwrite whatever changed behind the user's back.
   */
  const [rawBaseVersion, setRawBaseVersion] = useState<string | null>(null);
  const [rawBusy, setRawBusy] = useState(false);
  const [rawError, setRawError] = useState<string | null>(null);
  /** Second click on "载入磁盘版本": the first one only asks to discard the draft. */
  const [rawReloadArmed, setRawReloadArmed] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);
  const requestSeq = useRef(0);
  /**
   * Version each tier will be written against, keyed by the target directory
   * (null for global). A slow write on one project must not overwrite the
   * version the user is editing against on another.
   *
   * Only a completed `load` and a write's own result may move these. The
   * optimistic snapshot an edit produces still carries the version this save is
   * replacing, so deriving versions from every snapshot would turn the user's
   * own second click into a conflict from "another window".
   */
  const versionRef = useRef(new Map<string | null, Partial<Record<ClaudeSettingsScope, string | null>>>());

  const projectPaths = useMemo(() => new Set(projects.map((project) => project.path)), [projects]);
  const pickedPath = pickedProject && projectPaths.has(pickedProject) ? pickedProject : null;
  /**
   * The sidebar's current session may run in a member spelling (a linked
   * worktree or a merged source), so resolve it to the owning project instead
   * of matching only the project root. An unknown cwd does not fall back to an
   * unrelated first project; the picker asks the user to choose one.
   */
  const sidebarPath = useMemo(() => projectForPath(projects, cwd)?.path ?? null, [projects, cwd]);
  const activeProjectPath = pickedPath ?? sidebarPath ?? (cwd ? null : (projects[0]?.path ?? null));
  const hasProjects = projects.length > 0;
  const projectScopeEmpty = scope !== 'user' && !hasProjects;
  const projectScopeUnselected = scope !== 'user' && hasProjects && !activeProjectPath;
  const projectScopeUnavailable = projectScopeEmpty || projectScopeUnselected;
  /**
   * The global tier must not inherit the hidden project's values: a snapshot
   * taken with a project merges project/local into `effective` and provenance.
   */
  const requestCwd = scope === 'user' ? null : activeProjectPath;
  const currentSnapshot = snapshotCwd === requestCwd ? snapshot : null;
  /**
   * Read by `load` when the response lands and when a save triggers its own
   * refresh. A save that finishes after switching scope/project must refresh
   * the new target, never overwrite it with the old target's snapshot.
   */
  const requestCwdRef = useRef(requestCwd);
  requestCwdRef.current = requestCwd;

  const load = useCallback(async (silent = false): Promise<ClaudeSettingsSnapshot | null> => {
    const seq = ++requestSeq.current;
    const targetCwd = requestCwdRef.current;
    const isCurrent = () => seq === requestSeq.current && requestCwdRef.current === targetCwd;
    if (!silent) setLoading(true);
    try {
      const next = await api.claudeSettings(targetCwd);
      if (!isCurrent()) return null;
      const versions: Partial<Record<ClaudeSettingsScope, string | null>> = {};
      for (const file of next.files) {
        versions[file.scope] = file.exists ? (file.version ?? null) : null;
      }
      versionRef.current.set(targetCwd, versions);
      setSnapshot(next);
      setSnapshotCwd(targetCwd);
      setError(null);
      return next;
    } catch (err) {
      if (!isCurrent()) return null;
      setError(err instanceof Error ? err.message : t`加载设置失败`);
      return null;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [requestCwd, load]);

  useEffect(() => {
    if (revision > 0) void load(true);
  }, [revision, load]);

  const fileFor = useCallback(
    (target: ClaudeSettingsScope): ClaudeSettingsFile | null =>
      currentSnapshot?.files.find((file) => file.scope === target) ?? null,
    [currentSnapshot],
  );

  const scopeFile = fileFor(scope);
  /**
   * Stable identity while the file is absent or the snapshot is still loading.
   * `?? {}` here would mint a new object every render, which makes every memo
   * keyed on it recompute — and the env draft effect that depends on one of
   * those memos then re-fires forever.
   */
  const scopeValue = scopeFile?.value ?? EMPTY_SETTINGS;
  const effective = currentSnapshot?.effective ?? EMPTY_SETTINGS;
  const provenance = currentSnapshot?.provenance ?? EMPTY_PROVENANCE;

  /** Writes run one at a time, so each one sees the version the last one left. */
  const writeQueue = useRef<Promise<unknown>>(Promise.resolve());

  const applyPatch = useCallback(
    async (patch: Record<string, unknown>): Promise<boolean> => {
      const target = scope;
      const targetCwd = requestCwd;
      // Optimistic local merge against whatever the form currently holds, so a
      // second quick edit does not start from a stale copy of the file.
      setSnapshot((current) => {
        if (!current) return current;
        return {
          ...current,
          files: current.files.map((file) =>
            file.scope === target ? { ...file, value: patchValue(file.value, patch), exists: true } : file,
          ),
        };
      });
      const run = async (): Promise<boolean> => {
        try {
          const result = await api.saveClaudeSettings({
            scope: target,
            cwd: targetCwd,
            patch,
            ifVersion: versionRef.current.get(targetCwd)?.[target] ?? null,
          });
          // The server tells us the bytes it wrote; the next edit builds on
          // those instead of on the snapshot this one started from. Keyed by
          // target, so a write finishing after a switch stays out of the new
          // project's version state.
          const versions = versionRef.current.get(targetCwd) ?? {};
          versionRef.current.set(targetCwd, { ...versions, [target]: result.version ?? null });
          setToastIsError(false);
          setToast(result.unverified ? t`未能用 Claude Code 校验这处改动，请确认值合法` : t`已写入原生 settings.json`);
          void load(true);
          return true;
        } catch (err) {
          // The server rolls back a write the CLI would reject, so the message
          // explains what happened instead of claiming success. A 409 means the
          // file moved under this edit and nothing was written.
          setToastIsError(true);
          setToast(err instanceof Error ? err.message : t`保存失败`);
          void load(true);
          return false;
        }
      };
      const queued = writeQueue.current.then(run, run);
      writeQueue.current = queued.catch(() => undefined);
      return queued;
    },
    [scope, requestCwd, load],
  );

  const commitField = useCallback(
    (field: Field, raw: unknown) => {
      // Env-backed switches store a string: "1" for on and "" for off. The
      // empty string is false for both CLI checks and, unlike deleting the key,
      // overrides a lower scope that turned the same flag on. Clearing the
      // field's × removes the entry and restores inheritance.
      if (field.type === 'switch' && field.env) {
        void applyPatch({ [field.key]: raw ? '1' : '' });
        return;
      }
      let value: unknown = raw;
      if (field.type === 'list' && Array.isArray(raw)) {
        value = raw.length > 0 ? raw : null;
      }
      if (field.type === 'number' && raw === null) value = null;
      if (field.type === 'switch' && typeof raw === 'boolean') {
        value = raw;
      }
      // A field that owns a whole object cannot be cleared leaf by leaf: the
      // sibling it depends on (`statusLine.type`) would survive as an object the
      // CLI rejects, and the write would be rolled back. Clear the owner instead.
      if (field.resetClears && (value === null || value === '')) {
        void applyPatch({ [field.resetClears]: null });
        return;
      }
      // Some values are only valid next to a sibling (`statusLine.command`
      // needs `type: 'command'`); write both so the tier loads in one step.
      void applyPatch({ ...field.pins, [field.key]: value });
    },
    [applyPatch],
  );

  const envEntries = useMemo(() => {
    const env = scopeValue.env;
    if (!isPlainObject(env)) return [] as [string, string][];
    return Object.entries(env)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .sort((a, b) => a[0].localeCompare(b[0]));
  }, [scopeValue]);

  const [envDraft, setEnvDraft] = useState<[string, string][]>([]);
  const [revealedEnv, setRevealedEnv] = useState<Set<string>>(() => new Set());
  /**
   * Whether the draft holds work the file does not have yet.
   *
   * The draft follows the file — switching tier or re-reading must show the new
   * contents — but it must not follow it over unsaved typing. A save's own
   * refetch landing a moment later would otherwise wipe the next row the user
   * is already typing into.
   */
  const envDirty = useRef(false);
  // Switching tier is a deliberate move, so the other file's contents win over
  // a draft that belonged to the previous one.
  useEffect(() => {
    envDirty.current = false;
  }, [scope, requestCwd]);
  useEffect(() => {
    if (envDirty.current) return;
    setEnvDraft(envEntries);
  }, [envEntries]);
  const editEnvDraft = (next: (rows: [string, string][]) => [string, string][]) => {
    envDirty.current = true;
    setEnvDraft(next);
  };

  const saveEnv = async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of envDraft) {
      const name = key.trim();
      if (!name) continue;
      env[name] = value;
    }
    const saved = await applyPatch({ env: Object.keys(env).length > 0 ? env : null });
    // A rejected or conflicting save must leave the draft alone: clearing the
    // flag here would let the refetch replace the rows the user just typed and
    // closing the editor would take them away with it.
    if (!saved) return;
    envDirty.current = false;
    setEnvOpen(false);
  };

  const loadHistory = useCallback(async () => {
    setHistoryBusy(true);
    try {
      const result = await api.claudeSettingsHistory(scope, requestCwd);
      setHistory(result.snapshots);
    } catch {
      // History is supplementary; a failure must not block editing the file.
      setHistory([]);
    } finally {
      setHistoryBusy(false);
    }
  }, [scope, requestCwd]);

  const openRaw = useCallback(() => {
    setRawDraft(scopeFile?.text ?? '');
    setRawBaseVersion(rawVersionOf(scopeFile));
    setRawError(null);
    setRawReloadArmed(false);
    setRawOpen(true);
    void loadHistory();
  }, [scopeFile, loadHistory]);

  /**
   * Restoring is an ordinary write on the server: it is version-checked and
   * re-validated, so an old snapshot a newer CLI rejects comes back as an error
   * with the file untouched. Nothing is applied optimistically here.
   */
  const restore = async (id: string) => {
    setHistoryBusy(true);
    setRawError(null);
    const targetCwd = requestCwd;
    try {
      const result = await api.restoreClaudeSettings({
        scope,
        cwd: targetCwd,
        id,
        ifVersion: versionRef.current.get(targetCwd)?.[scope] ?? null,
      });
      const versions = versionRef.current.get(targetCwd) ?? {};
      versionRef.current.set(targetCwd, { ...versions, [scope]: result.version ?? null });
      setToastIsError(false);
      setToast(result.unverified ? t`未能用 Claude Code 校验这处改动，请确认值合法` : t`已恢复到这个版本`);
      setRawOpen(false);
      await load(true);
    } catch (err) {
      setRawError(err instanceof Error ? err.message : t`恢复失败`);
      if (err instanceof ApiError && err.status === 409) void load(true);
    } finally {
      setHistoryBusy(false);
    }
  };

  /**
   * Selection to apply once the raw editor has rendered the draft. The dialog
   * is not in the DOM on the tick it opens, and a timer that reached for a
   * global `.cs-raw-editor` would land on whatever dialog is open when it
   * fires — including a different scope's, or one already closed.
   */
  const pendingSelection = useRef<{ key: string; text: string } | null>(null);
  const rawEditorRef = useRef<HTMLTextAreaElement | null>(null);

  /** Opens the raw editor with the offending key selected, for a one-click fix. */
  const editRawJson = useCallback(
    (key: string) => {
      const text = scopeFile?.text ?? '';
      setRawDraft(text);
      setRawBaseVersion(rawVersionOf(scopeFile));
      setRawError(null);
      setRawReloadArmed(false);
      setRawOpen(true);
      void loadHistory();
      pendingSelection.current = { key, text };
    },
    [scopeFile, loadHistory],
  );

  useEffect(() => {
    const pending = pendingSelection.current;
    const area = rawEditorRef.current;
    if (!rawOpen || !pending || !area) return;
    pendingSelection.current = null;
    const leaf = pending.key.split('.').pop() ?? pending.key;
    const at = pending.text.indexOf(`"${leaf}"`);
    if (at < 0) return;
    area.focus();
    area.setSelectionRange(at, at + leaf.length + 2);
    const line = pending.text.slice(0, at).split('\n').length;
    area.scrollTop = Math.max(0, (line - 4) * 18);
  }, [rawOpen]);

  const saveRaw = async () => {
    setRawBusy(true);
    setRawError(null);
    const targetCwd = requestCwd;
    try {
      const result = await api.writeClaudeSettingsFile({
        scope,
        cwd: targetCwd,
        text: rawDraft,
        // The version the dialog opened with: if a field elsewhere (or another
        // window) rewrote the file, saving would silently discard that edit.
        ifVersion: rawBaseVersion,
      });
      const versions = versionRef.current.get(targetCwd) ?? {};
      versionRef.current.set(targetCwd, { ...versions, [scope]: result.version ?? null });
      setToastIsError(false);
      setToast(result.unverified ? t`未能用 Claude Code 校验这处改动，请确认值合法` : t`原始 JSON 已保存`);
      setRawOpen(false);
      await load(true);
    } catch (err) {
      // Keep the dialog open so the text the user typed is not lost.
      setRawError(err instanceof Error ? err.message : t`保存失败`);
      if (err instanceof ApiError && err.status === 409) void load(true);
    } finally {
      setRawBusy(false);
    }
  };

  /**
   * The escape hatch after a conflict. The dialog keeps the typed text but its
   * base version is still the one it opened with, so retrying sends the same
   * stale version and fails again forever. This refreshes both the draft and
   * the base version from disk — deliberately discarding the draft, since
   * adopting the new version while keeping it would bypass the conflict check
   * and overwrite whatever the other writer saved.
   */
  const reloadRaw = async () => {
    setRawBusy(true);
    setRawError(null);
    try {
      const next = await load(true);
      if (!next) return;
      const file = next.files.find((item) => item.scope === scope) ?? null;
      setRawDraft(file?.text ?? '');
      setRawBaseVersion(rawVersionOf(file));
    } finally {
      setRawBusy(false);
      setRawReloadArmed(false);
    }
  };

  const changeScope = (next: ClaudeSettingsScope) => {
    if (next === scope) return;
    // Only a different resolved file needs a fresh snapshot; project <-> local
    // share the same project snapshot.
    if ((next === 'user' ? null : activeProjectPath) !== requestCwd) setLoading(true);
    setScope(next);
  };

  const changeProject = (next: string) => {
    if (next === activeProjectPath) return;
    if (scope !== 'user') setLoading(true);
    setPickedProject(next);
  };

  const projectOptions = useMemo(
    () =>
      projects.map((project) => ({
        value: project.path,
        label: project.name,
        description: project.path,
        icon: <FolderIcon size={13} />,
      })),
    [projects],
  );

  // A query always searches every field, whichever view is open, so moving a
  // managed or deprecated key out of 常用 never makes it unreachable. Without a
  // query the view decides: 常用 is the curated subset, 全部 drops the fields
  // that cannot be written here, and 组织托管 shows exactly those.
  const visibleGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const kindOf = (field: Field): string =>
      MANAGED_KEYS.has(field.key) ? t`仅托管` : DEPRECATED_KEYS.has(field.key) ? t`已废弃` : '';
    const matches = (field: Field): boolean =>
      `${field.label} ${field.key} ${field.desc ?? ''} ${kindOf(field)}`.toLowerCase().includes(needle);
    if (needle) {
      return GROUPS.flatMap((group) => {
        const heading = `${group.title} ${group.desc}`.toLowerCase();
        if (heading.includes(needle)) return [group];
        const fields = group.fields.filter(matches);
        return fields.length > 0 ? [{ ...group, fields }] : [];
      });
    }
    return GROUPS.flatMap((group) => {
      const fields = group.fields.filter((field) => {
        if (view === 'managed') return MANAGED_KEYS.has(field.key);
        if (view === 'all') return !MANAGED_KEYS.has(field.key);
        return COMMON_KEYS.has(field.key);
      });
      // An empty group is noise: the view is about the fields, not the schema.
      return fields.length > 0 ? [{ ...group, fields }] : [];
    });
  }, [query, locale, view]);

  const searching = query.trim().length > 0;
  // The env editor is not part of the managed policy layer, so it stays out of
  // that view. A search is global and may still match it.
  const envMatches =
    (searching || view !== 'managed') && (!searching || ENV_GROUP_TEXT.includes(query.trim().toLowerCase()));
  const noResults = searching && visibleGroups.length === 0 && !envMatches;
  // Nothing below the empty/loading placeholder may render from a stale
  // snapshot: the project tier has no file to edit without a project.
  const contentReady = !projectScopeUnavailable && !loading && currentSnapshot !== null;

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>Claude Code</h2>
        <p>
          {t`编辑 Claude Code 原生的`} <code>settings.json</code>
          {t`，与终端里的`} <code>claude</code>
          {t` 共用。`}
        </p>
      </header>

      <div className="cs-toolbar">
        <div className="cs-toolbar-main">
          <SegmentedTabs
            items={SCOPES.map((item) => ({ id: item.id, label: item.label, tip: item.hint }))}
            value={scope}
            onChange={changeScope}
            label={t`设置范围`}
          />
          {scope !== 'user' && hasProjects && (
            <div className="cs-project-select">
              <Select
                value={activeProjectPath ?? ''}
                options={projectOptions}
                label={t`项目`}
                placeholder={t`选择项目`}
                onChange={changeProject}
              />
            </div>
          )}
        </div>
        <div className="cs-toolbar-actions">
          <Input
            className="cs-search"
            value={query}
            placeholder={t`搜索设置`}
            aria-label={t`搜索 Claude Code 设置`}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Tip text={t`重新加载`}>
            <button type="button" className="btn-ghost small" onClick={() => void load()}>
              <RefreshIcon size={13} />
              {t`刷新`}
            </button>
          </Tip>
          <button
            type="button"
            className="btn-ghost small"
            disabled={loading || projectScopeUnavailable || currentSnapshot === null}
            onClick={openRaw}
          >
            <FolderIcon size={13} />
            {t`原始 JSON`}
          </button>
        </div>
      </div>

      {contentReady && scopeFile && (
        <p className="cs-scope-hint">
          <code className="cs-scope-path">{scopeFile.path}</code>
          {!scopeFile.exists && (
            <>
              <span>·</span>
              <span className="cs-scope-missing">{t`尚未创建`}</span>
            </>
          )}
        </p>
      )}

      {contentReady && (
        <div className="cs-view">
          <SegmentedTabs items={VIEWS} value={view} onChange={setView} label={t`显示`} />
          <span className="cs-view-note">
            {searching
              ? t`搜索覆盖全部设置。`
              : view === 'common'
                ? t`日常项；搜索可找到全部。`
                : view === 'managed'
                  ? t`只在组织托管层生效，不能在这里修改。`
                  : t`全部可编辑项。`}
          </span>
        </div>
      )}

      {error && currentSnapshot && (
        <div className="settings-hint cs-error">
          <WarningIcon size={14} />
          <span>{error}</span>
        </div>
      )}
      {contentReady && scopeFile?.error && (
        <div className="settings-hint cs-error">
          <WarningIcon size={14} />
          <span>{t`文件无法解析（${scopeFile.error}）。请修复后用原始 JSON 保存。`}</span>
        </div>
      )}
      {contentReady && scopeFile?.relaxed && !scopeFile.error && (
        <div className="settings-hint cs-error">
          <WarningIcon size={14} />
          <span>{t`文件含注释或尾逗号，Claude Code 会整份忽略（权限规则也失效）。请用原始 JSON 改成标准 JSON。`}</span>
        </div>
      )}
      {contentReady && scopeFile?.invalidKeys && scopeFile.invalidKeys.length > 0 && !scopeFile.error && (
        <div className="settings-hint cs-error cs-invalid">
          <WarningIcon size={14} />
          <div>
            <strong>{t`Claude Code 正在整份忽略这个文件`}</strong>
            <p>{t`全部权限规则、hooks、环境变量和模型设置都未生效。请修正这些键后保存：`}</p>
            <ul className="cs-invalid-keys">
              {scopeFile.invalidKeys.map((key) => (
                <li key={key}>
                  <code>{key}</code>
                  <button type="button" className="cs-invalid-goto" onClick={() => void editRawJson(key)}>
                    {t`编辑`}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {projectScopeEmpty ? (
        <div className="settings-empty">
          <span className="settings-empty-icon">
            <FolderIcon size={18} />
          </span>
          <div>
            <strong>{t`还没有项目`}</strong>
            <p>{t`先在侧栏添加项目。`}</p>
          </div>
        </div>
      ) : projectScopeUnselected ? (
        <div className="settings-empty">
          <span className="settings-empty-icon">
            <FolderIcon size={18} />
          </span>
          <div>
            <strong>{t`选择一个项目`}</strong>
            <p>{t`在上方选择要编辑的项目。`}</p>
          </div>
        </div>
      ) : loading ? (
        <div className="settings-empty">
          <span className="settings-empty-icon">
            <RefreshIcon size={18} />
          </span>
          <div>
            <strong>{t`正在加载设置…`}</strong>
          </div>
        </div>
      ) : !currentSnapshot ? (
        <div className="settings-empty">
          <span className="settings-empty-icon">
            <WarningIcon size={18} />
          </span>
          <div>
            <strong>{t`加载设置失败`}</strong>
            <p>{error}</p>
          </div>
        </div>
      ) : (
        visibleGroups.map((group) => {
          const Icon = group.icon;
          const open = searching || (openGroups[group.id] ?? group.id === 'model');
          return (
            <section className="cs-group" key={group.id}>
              <button
                type="button"
                className={`cs-group-head ${open ? 'open' : ''}`}
                aria-expanded={open}
                onClick={() => setOpenGroups((current) => ({ ...current, [group.id]: !open }))}
              >
                <span className="cs-group-icon">
                  <Icon size={18} />
                </span>
                <span className="cs-group-title">
                  <strong>{group.title}</strong>
                  <span>{group.desc}</span>
                </span>
                <ChevronDown size={16} className="cs-group-chevron" />
              </button>
              {open && (
                <div className="cs-group-body">
                  {group.fields.map((field) => {
                    const own = readPath(scopeValue, field.key);
                    const inherited = readPath(effective, field.key);
                    const value = own !== undefined ? own : inherited;
                    // A sub-field of an object the CLI only accepts as a whole
                    // is meaningless on its own; writing it would produce an
                    // object the tier rejects. The check has to look at this
                    // tier, not at the merged value: a patch is merged into the
                    // tier's own file, so a parent inherited from a lower tier
                    // does not make `{statusLine: {padding: 2}}` valid here.
                    const parentValue = field.needsParent ? readPath(scopeValue, field.needsParent) : undefined;
                    const blocked =
                      field.needsParent !== undefined &&
                      (parentValue === undefined || parentValue === null || parentValue === '');
                    const managed = MANAGED_KEYS.has(field.key);
                    const deprecated = DEPRECATED_KEYS.has(field.key);
                    const coverField = field.coveredBy ? FIELDS_BY_KEY.get(field.coveredBy) : undefined;
                    const covered = coverField ? isSwitchOn(coverField, readPath(effective, coverField.key)) : false;
                    // A managed-only key written here is dropped by the CLI, so
                    // the control is read-only instead of silently doing nothing.
                    const disabled = blocked || managed || covered;
                    const source = provenance[field.key.split('.')[0]]?.source;
                    // Provenance is per top-level key, so a sibling key in the same
                    // object would otherwise look inherited. Only claim it when the
                    // named tier actually sets this exact path.
                    const sourceFile =
                      source === 'user' || source === 'project' || source === 'local'
                        ? currentSnapshot?.files.find((file) => file.scope === source)
                        : undefined;
                    const sourceSetsPath = sourceFile
                      ? readPath(sourceFile.value, field.key) !== undefined
                      : Boolean(source);
                    const fromOther = own === undefined && inherited !== undefined && sourceSetsPath;
                    // Only claim inheritance when a lower tier actually sets the value.
                    // Badges stay in plain words: "tier" and "inherit" mean nothing
                    // to someone who has never opened a settings.json.
                    const sourceLabel =
                      source === 'managed'
                        ? t`托管`
                        : source === 'flag'
                          ? t`命令行`
                          : SCOPES.find((item) => item.id === source)?.label;
                    // An unset switch still has a native default. Show it instead of
                    // rendering every absent key as off. A default the CLI decides
                    // per account/plan/install cannot be shown as on or off, so it
                    // stays off and the badge says the key is unset.
                    const unset = own === undefined && inherited === undefined;
                    const defaultState = field.type === 'switch' ? switchDefault(field) : 'off';
                    const showDefault = field.type === 'switch' && unset && !blocked && !covered;
                    const checked = isSwitchOn(field, value) || covered || (unset && defaultState === 'on');
                    const badge = managed
                      ? t`仅托管`
                      : deprecated
                        ? t`已废弃`
                        : covered
                          ? t`已包含`
                          : fromOther && sourceLabel
                            ? t`来自${sourceLabel}`
                            : showDefault
                              ? switchDefaultLabel(defaultState)
                              : '';
                    return (
                      <div className="settings-row cs-row" key={field.key}>
                        <div className="settings-row-label">
                          <div>
                            {field.label}
                            {badge &&
                              (showDefault && !managed && !deprecated ? (
                                <Tip text={switchDefaultTip(defaultState)}>
                                  <span className="cs-badge default">{badge}</span>
                                </Tip>
                              ) : (
                                <span
                                  className={`cs-badge${
                                    managed
                                      ? ' managed'
                                      : deprecated
                                        ? ' deprecated'
                                        : fromOther || covered
                                          ? ' inherited'
                                          : ''
                                  }`}
                                >
                                  {badge}
                                </span>
                              ))}
                          </div>
                          {field.desc && <p>{field.desc}</p>}
                          {covered && (
                            <p className="cs-inherit">
                              {t`已由“${FIELD_LABELS.get(field.coveredBy ?? '') ?? field.coveredBy ?? ''}”统一关闭`}
                            </p>
                          )}
                          {blocked && (
                            <p className="cs-inherit">
                              {t`这里还没有“`}
                              {FIELD_LABELS.get(field.needsParent ?? '') ?? field.needsParent}
                              {t`”。先在当前范围填好它，才能修改这一项`}
                            </p>
                          )}
                          {managed && (searching || view !== 'managed') && (
                            <p className="cs-inherit">{t`只能由组织托管层下发，在这里修改不会生效。`}</p>
                          )}
                        </div>
                        <div className={`cs-control ${disabled ? 'cs-control-blocked' : ''}`}>
                          <div
                            className="cs-control-inner"
                            // Blocked sub-fields stay visible so the dependency is
                            // discoverable, but cannot be edited until the parent
                            // they belong to exists. Managed-only keys are visible
                            // too, as a read-only view of the policy layer. `inert`
                            // also removes both from the tab order.
                            inert={disabled || undefined}
                            aria-disabled={disabled || undefined}
                            style={disabled ? { opacity: 0.45 } : undefined}
                          >
                            {field.type === 'switch' && (
                              <Switch
                                checked={checked}
                                label={field.label}
                                onChange={(next) => commitField(field, next)}
                              />
                            )}
                            {(field.type === 'text' || field.type === 'list') && (
                              <TextField
                                value={
                                  field.type === 'list' && Array.isArray(value)
                                    ? value.join(', ')
                                    : typeof value === 'string'
                                      ? value
                                      : ''
                                }
                                placeholder={field.placeholder}
                                ariaLabel={field.label}
                                mono={field.key.includes('command') || field.key === 'model'}
                                onCommit={(next) => {
                                  if (field.type === 'list') {
                                    const items = next
                                      .split(',')
                                      .map((item) => item.trim())
                                      .filter(Boolean);
                                    commitField(field, items.length > 0 ? items : null);
                                    return;
                                  }
                                  commitField(field, next || null);
                                }}
                              />
                            )}
                            {field.type === 'lines' && (
                              <LinesField
                                value={
                                  Array.isArray(value)
                                    ? value.filter((item) => typeof item === 'string').join('\n')
                                    : typeof value === 'string'
                                      ? value
                                      : ''
                                }
                                field={field}
                                onCommit={(next) => commitField(field, next)}
                              />
                            )}
                            {field.type === 'number' && (
                              <NumberField
                                value={typeof value === 'number' ? value : undefined}
                                field={field}
                                onCommit={(next) => commitField(field, next)}
                              />
                            )}
                            {field.type === 'select' && (
                              <SelectField
                                value={typeof value === 'string' ? value : undefined}
                                field={field}
                                onCommit={(next) => commitField(field, next)}
                              />
                            )}
                            {field.type === 'json' &&
                              (managed ? (
                                <span className="settings-value">{labelFor(value, field)}</span>
                              ) : (
                                <button type="button" className="btn-ghost small" onClick={openRaw}>
                                  {t`在原始 JSON 中编辑`}
                                </button>
                              ))}
                          </div>
                          {own !== undefined && !disabled && (
                            <Tip text={t`清除这里的设置，恢复默认值或其他范围的设置`}>
                              <button
                                type="button"
                                className="cs-reset"
                                aria-label={t`清除 ${field.label}`}
                                onClick={() => void applyPatch({ [field.resetClears ?? field.key]: null })}
                              >
                                ×
                              </button>
                            </Tip>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })
      )}

      {contentReady && noResults && (
        <div className="settings-empty cs-no-results">
          <span className="settings-empty-icon">
            <InfoIcon size={18} />
          </span>
          <div>
            <strong>{t`暂无匹配的设置项`}</strong>
            <p>{t`换一个关键词，或直接编辑原始 JSON。`}</p>
          </div>
        </div>
      )}

      {/* environment variables: a free-form map, so it gets its own editor */}
      {contentReady && envMatches && (
        <section className="cs-group">
          <button
            type="button"
            className={`cs-group-head ${envOpen ? 'open' : ''}`}
            aria-expanded={envOpen}
            onClick={() => setEnvOpen((open) => !open)}
          >
            <span className="cs-group-icon">
              <GlobeIcon size={18} />
            </span>
            <span className="cs-group-title">
              <strong>{t`环境变量`}</strong>
              <span>{t`设置环境变量，Claude Code 启动的进程都能读到`}</span>
            </span>
            <ChevronDown size={16} className="cs-group-chevron" />
          </button>
          {envOpen && (
            <div className="cs-group-body">
              <div className="cs-env-list">
                {envDraft.length === 0 && <p className="cs-env-empty">{t`暂无环境变量`}</p>}
                {envDraft.map(([key, value], index) => {
                  // Values that look like credentials stay masked until the user
                  // asks to reveal them, so a shared screen does not leak them.
                  const secret = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i.test(key);
                  const revealed = revealedEnv.has(key);
                  // Keyed by position, not by the name the user is typing: a key
                  // that follows the name remounts the row on every keystroke,
                  // and the remount takes the focus away.
                  return (
                    <div className="cs-env-row" key={index}>
                      <Input
                        className="settings-field mono"
                        value={key}
                        aria-label={t`环境变量名 ${index + 1}`}
                        placeholder="NAME"
                        spellCheck={false}
                        onChange={(event) =>
                          editEnvDraft((rows) =>
                            rows.map((row, rowIndex) => (rowIndex === index ? [event.target.value, row[1]] : row)),
                          )
                        }
                      />
                      <Input
                        className={`settings-field mono${secret && !revealed ? ' cs-masked' : ''}`}
                        type="text"
                        value={value}
                        aria-label={t`环境变量值 ${index + 1}`}
                        placeholder="value"
                        spellCheck={false}
                        onChange={(event) =>
                          editEnvDraft((rows) =>
                            rows.map((row, rowIndex) => (rowIndex === index ? [row[0], event.target.value] : row)),
                          )
                        }
                      />
                      {secret && (
                        <button
                          type="button"
                          className="btn-ghost small cs-env-reveal"
                          onClick={() =>
                            setRevealedEnv((current) => {
                              const next = new Set(current);
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              return next;
                            })
                          }
                        >
                          {revealed ? t`隐藏` : t`显示`}
                        </button>
                      )}
                      <Tip text={t`删除这个环境变量`}>
                        <button
                          type="button"
                          className="cs-reset"
                          aria-label={t`删除环境变量 ${key || index + 1}`}
                          onClick={() => editEnvDraft((rows) => rows.filter((_, rowIndex) => rowIndex !== index))}
                        >
                          ×
                        </button>
                      </Tip>
                    </div>
                  );
                })}
                <div className="cs-env-actions">
                  <button
                    type="button"
                    className="btn-ghost small"
                    onClick={() => editEnvDraft((rows) => [...rows, ['', '']])}
                  >
                    {t`添加变量`}
                  </button>
                  <button type="button" className="btn-primary small" onClick={() => void saveEnv()}>
                    {t`保存`}
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {rawOpen && (
        <Dialog
          aria-labelledby="cs-raw-title"
          scrimClassName="cs-raw-scrim"
          className="modal cs-raw-modal"
          onClose={() => setRawOpen(false)}
        >
          <div className="modal-head">
            <h2 id="cs-raw-title">
              {t`原始 JSON ·`} {SCOPES.find((item) => item.id === scope)?.label ?? scope}
            </h2>
            <button type="button" className="btn-icon" aria-label={t`关闭`} onClick={() => setRawOpen(false)}>
              <XIcon size={17} />
            </button>
          </div>
          <div className="cs-raw-body">
            <code className="cs-raw-path">{scopeFile?.path ?? t`未选择项目`}</code>
            <Textarea
              ref={rawEditorRef}
              className="cs-raw-editor"
              value={rawDraft}
              spellCheck={false}
              aria-label={t`原始设置 JSON`}
              autoFocus
              onChange={(event) => {
                setRawDraft(event.target.value);
                setRawReloadArmed(false);
              }}
            />
            {rawError ? (
              <Notice tone="danger" className="cs-raw-error">
                {rawError}
              </Notice>
            ) : (
              <p className="cs-raw-hint">{t`Claude Code 只接受标准 JSON；注释和尾逗号会让它丢弃整个文件。`}</p>
            )}
            <div className="cs-history">
              <div className="cs-history-head">
                <span>{t`历史版本`}</span>
                <button
                  type="button"
                  className="btn-ghost small"
                  onClick={() => void loadHistory()}
                  disabled={historyBusy}
                >
                  <RefreshIcon size={12} />
                  {t`刷新`}
                </button>
              </div>
              {historyBusy && history.length === 0 ? (
                <p className="cs-history-empty">{t`加载中…`}</p>
              ) : history.length === 0 ? (
                <p className="cs-history-empty">{t`Hermit 尚未改过这个文件；每次界面保存前会备份，最多 20 份。`}</p>
              ) : (
                <ul className="cs-history-list hm-scroll-reserve">
                  {history.map((item, index) => (
                    <li key={item.id}>
                      <span className="cs-history-time">{formatSnapshotTime(item.at)}</span>
                      {index === 0 && <span className="cs-history-tag">{t`最近一次改动前`}</span>}
                      <button
                        type="button"
                        className="cs-history-restore"
                        disabled={historyBusy}
                        onClick={() => void restore(item.id)}
                      >
                        {t`恢复`}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="modal-foot">
            <div className="modal-actions">
              {rawError && (
                <button
                  type="button"
                  className="btn-ghost small"
                  disabled={rawBusy}
                  onClick={() => {
                    if (!rawReloadArmed && rawDraft !== (scopeFile?.text ?? '')) {
                      setRawReloadArmed(true);
                      return;
                    }
                    void reloadRaw();
                  }}
                >
                  {rawReloadArmed ? t`丢弃并加载` : t`加载磁盘版本`}
                </button>
              )}
              <button type="button" className="btn-ghost small" onClick={() => setRawOpen(false)}>
                {t`取消`}
              </button>
              <button type="button" className="btn-primary small" disabled={rawBusy} onClick={() => void saveRaw()}>
                {rawBusy ? t`保存中…` : t`保存文件`}
              </button>
            </div>
          </div>
        </Dialog>
      )}

      {contentReady && (
        <div className="settings-hint">
          <InfoIcon size={14} />
          <span>
            {scope === 'user'
              ? t`修改立即写入全局设置；运行中的会话从下一轮生效。`
              : scope === 'project'
                ? t`修改立即写入这个项目的 .claude/settings.json（随仓库共享）；运行中的会话从下一轮生效。`
                : t`修改立即写入这个项目的 .claude/settings.local.json（仅本机）；运行中的会话从下一轮生效。`}
          </span>
        </div>
      )}

      <Toast
        message={toast}
        tone={toastIsError ? 'error' : 'info'}
        icon={toastIsError ? <WarningIcon size={14} /> : <CheckIcon size={14} />}
        placement="inline"
        duration={2600}
        className="cs-toast"
        onDismiss={() => setToast(null)}
      />
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentBackend, AgentBackendInfo, ExtensionModuleView, ProjectInfo } from '@hermit/protocol';
import { EXTENSION_MODULE_ORDER } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Select } from '../ui/Select';
import { Skeleton } from '../ui/Skeleton';
import { Tip } from '../ui/Tooltip';
import { MobileRootHeader } from '../mobile/MobileShell';
import { EngineMark } from '../EngineMark';
import { RefreshIcon, SearchIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { backendName } from '../../utils/backend';
import { api, ApiError } from '../../api';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSearch,
  errorMessage,
  moduleHasAction,
  moduleMeta,
  type ExtensionModule,
  type ModulePageProps,
} from './shared';
import { ExtensionsSkeleton } from './ExtensionsSkeleton';
import { ExtensionRowCard } from './ExtensionRowCard';
import { useExtensionsData, MCP_RELOAD_PENDING_KEY, SCAN_PENDING_KEY } from './useExtensionsData';
import { adoptCompleteViews, resolveExtensionViews, type LazyReadRequests } from './lazyViews';
import { readExtensionsViewPrefs, resolvedTab, restoredBackend, writeExtensionsViewPrefs } from './viewPrefs';
import { PluginsPage } from './PluginsPage';
import { SkillsPage } from './SkillsPage';
import { HooksPage } from './HooksPage';
import { McpPage } from './McpPage';

interface Props {
  /** The runtime in use; the page opens on its provider. */
  backend: AgentBackend;
  /** Project the runtime's per-project view resolves against. */
  cwd?: string | null;
  /** Bumped when another client writes Claude Code settings. */
  revision: number;
  /** Sidebar projects; the overview's project groups are derived from them. */
  projects: ProjectInfo[];
  /** Runtimes this build knows; more than one provider gets a switcher. */
  backends?: AgentBackendInfo[] | null;
  onToast: (message: string) => void;
  /** Phone root page: a compact navigation bar owns the title. */
  phone?: boolean;
}

const KNOWN_MODULES: readonly ExtensionModule[] = EXTENSION_MODULE_ORDER;

function moduleOf(view: ExtensionModuleView): ExtensionModule | null {
  return (KNOWN_MODULES as readonly string[]).includes(view.id) ? (view.id as ExtensionModule) : null;
}

function viewLabel(view: ExtensionModuleView): string {
  const known = moduleOf(view);
  return known ? moduleMeta(known).label : view.label;
}

/** A module Hermit has no dedicated page for: base fields only, no shell. */
function GenericModulePage({ view, query }: { view: ExtensionModuleView; query: string }) {
  const needle = query.trim().toLowerCase();
  const items = view.items.filter(
    (item) => !needle || [item.title, item.subtitle ?? ''].some((value) => value.toLowerCase().includes(needle)),
  );
  return (
    <ExtPageScaffold>
      {view.error && (
        <div className="settings-hint cs-error">
          <span>{view.error.message}</span>
        </div>
      )}
      {items.length === 0 ? (
        <ExtEmpty title={t`暂无内容`} />
      ) : (
        <div className="ext-row-grid">
          {items.map((item) => (
            <ExtensionRowCard
              key={item.id}
              title={item.title}
              description={item.subtitle}
              control={
                item.enabled !== undefined ? (
                  <span className="ext-row-state">{item.enabled ? t`启用` : t`停用`}</span>
                ) : undefined
              }
            />
          ))}
        </div>
      )}
    </ExtPageScaffold>
  );
}

/**
 * The shell around the extension modules. Every provider publishes the same
 * container; the page renders whatever modules it declares and picks a page by
 * the module's kind, never by a backend name. A runtime without plugins or
 * hooks never shows an empty shell for them.
 */
export function ExtensionsView({
  backend,
  cwd = null,
  revision,
  projects,
  backends = null,
  onToast,
  phone = false,
}: Props) {
  // Reopening the page restores the runtime the user picked last and that
  // runtime's module. The session's runtime only wins when the remembered one
  // is gone, or when the session itself switches runtime later.
  const [initial] = useState(() => {
    const prefs = readExtensionsViewPrefs();
    const selected = restoredBackend(prefs.backend, backend, null);
    return { remembered: prefs.backend, selected, tab: prefs.tabs[selected] ?? null, tabs: prefs.tabs };
  });
  const [selected, setSelected] = useState<AgentBackend>(initial.selected);
  const [tab, setTab] = useState<string | null>(initial.tab);
  const tabsRef = useRef<Record<string, string>>(initial.tabs);
  const rememberedRef = useRef<AgentBackend | null>(initial.remembered);
  const [query, setQuery] = useState('');
  // The phone keeps search off the toolbar: the header search button reveals
  // one row above the module switcher and focuses it.
  const [searchOpen, setSearchOpen] = useState(false);
  /** Lazy modules after their read: a view, or null when the runtime lacks it. */
  const [lazyViews, setLazyViews] = useState<Record<string, ExtensionModuleView | null>>({});
  const [lazyLoading, setLazyLoading] = useState<string | null>(null);
  const projectsKey = projects.map((project) => `${project.path}\u0000${project.name}`).join('\u0001');

  const persistPrefs = useCallback((remembered: AgentBackend | null) => {
    rememberedRef.current = remembered;
    writeExtensionsViewPrefs({ backend: remembered, tabs: tabsRef.current });
  }, []);

  // A conversation switch follows its runtime, and replaces the remembered
  // choice: the page follows what the user is actually looking at. This runs
  // only on a real change, so mounting keeps the restored selection.
  const sessionBackendRef = useRef(backend);
  useEffect(() => {
    if (sessionBackendRef.current === backend) return;
    sessionBackendRef.current = backend;
    setSelected(backend);
    setTab(tabsRef.current[backend] ?? null);
    persistPrefs(backend);
  }, [backend, persistPrefs]);

  const providers = useMemo(() => {
    const known = (backends ?? [])
      .filter((info) => info.available && info.features.includes('extensions'))
      .map((info) => info.backend);
    // The current runtime stays selectable even while /api/backends is still
    // loading: it is the one the user is already looking at.
    return known.includes(backend) ? known : [backend, ...known];
  }, [backends, backend]);

  useEffect(() => {
    // Until the available list arrives, the restored runtime is trusted; after
    // that, one that no longer offers extensions falls back to the session's
    // runtime. The fallback is not written back, so the preference survives an
    // uninstall/reinstall.
    if (backends === null || providers.includes(selected)) return;
    setSelected(backend);
    setTab(tabsRef.current[backend] ?? null);
  }, [backends, providers, selected, backend]);

  const ext = useExtensionsData({ backend: selected, cwd, revision, projectsKey, onToast });
  const snapshot = ext.snapshot;
  const declaredViews = useMemo(() => snapshot?.moduleViews ?? [], [snapshot]);
  // A lazy module is declared in the container but its rows arrive later.
  // Until then the tab is visible with the stub; a runtime that lacks the
  // module removes it instead of leaving an empty shell.
  //
  // A complete module (for example the plugin list a write answers with) wins
  // over the cache; only a lazy declaration defers to what we read before. That
  // keeps a later overview scan's stub from replacing rows already on screen.
  const views = resolveExtensionViews(declaredViews, lazyViews);
  const lazyIds = useMemo(
    () => new Set(declaredViews.filter((view) => view.lazy).map((view) => view.id)),
    [declaredViews],
  );
  const tabs = views.map((view) => ({ id: view.id, label: viewLabel(view) }));
  const activeTab = resolvedTab(
    tab,
    views.map((view) => view.id),
    views.filter((view) => !lazyIds.has(view.id)).map((view) => view.id),
  );
  const activeView = activeTab ? (views.find((view) => view.id === activeTab) ?? null) : null;

  // Reset the lazy cache when the page resolves another provider, project or
  // external revision; the next tab visit reads the module again. A write does
  // not reset it: loaded rows stay until the refresh below lands.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const lazyEpochRef = useRef(0);
  const lazyRequestRef = useRef<LazyReadRequests>({});
  const lazyViewsRef = useRef(lazyViews);
  lazyViewsRef.current = lazyViews;
  useEffect(() => {
    lazyEpochRef.current += 1;
    lazyRequestRef.current = {};
    setLazyViews({});
    setLazyLoading(null);
  }, [selected, cwd, revision, projectsKey]);

  const loadLazy = useCallback(
    async (view: ExtensionModuleView, refresh: boolean): Promise<void> => {
      if (!snapshotRef.current) return;
      const epoch = lazyEpochRef.current;
      const requestId = (lazyRequestRef.current[view.id] ?? 0) + 1;
      lazyRequestRef.current[view.id] = requestId;
      // Only the newest request for this module on this provider/project may
      // paint; a scan landing meanwhile no longer discards it.
      const isCurrent = () => lazyEpochRef.current === epoch && lazyRequestRef.current[view.id] === requestId;
      setLazyLoading(view.id);
      try {
        const loaded = await api.extensionModule(selected, view.id, cwd, { refresh });
        if (!isCurrent()) return;
        setLazyViews((entries) => ({ ...entries, [view.id]: loaded }));
      } catch (cause) {
        if (!isCurrent()) return;
        const bodyCode = cause instanceof ApiError ? cause.body?.code : undefined;
        if (cause instanceof ApiError && bodyCode === 'extension_action_unsupported') {
          setLazyViews((entries) => ({ ...entries, [view.id]: null }));
        } else {
          setLazyViews((entries) => ({
            ...entries,
            [view.id]: {
              ...view,
              error: { code: 'module_load_failed', message: errorMessage(cause, t`加载失败`) },
            },
          }));
        }
      } finally {
        if (isCurrent()) setLazyLoading((current) => (current === view.id ? null : current));
      }
    },
    [selected, cwd],
  );

  // A complete declaration of a module we read lazily (a write's fresh answer)
  // becomes the cached rows, so the stub of a later scan cannot roll them back.
  // It also supersedes a lazy read issued before it: that answer must not
  // overwrite the write's rows when it lands late.
  useEffect(() => {
    const entries = lazyViewsRef.current;
    const next = adoptCompleteViews(entries, declaredViews, lazyRequestRef.current);
    if (next !== entries) setLazyViews(next);
  }, [declaredViews]);

  // After a write, refresh the lazy modules already on screen in place: the old
  // rows stay until the fresh answer lands, so the page never flashes its stub.
  const lastWriteRevisionRef = useRef(ext.writeRevision);
  useEffect(() => {
    if (lastWriteRevisionRef.current === ext.writeRevision) return;
    lastWriteRevisionRef.current = ext.writeRevision;
    const declared = new Map(declaredViews.map((view) => [view.id, view]));
    for (const [id, loaded] of Object.entries(lazyViews)) {
      const view = declared.get(id);
      if (loaded && view?.lazy) void loadLazy(view, true);
    }
  }, [ext.writeRevision, declaredViews, lazyViews, loadLazy]);

  // Read a lazy module when its tab is first shown.
  useEffect(() => {
    if (!activeView?.lazy || activeView.id in lazyViews || lazyLoading === activeView.id) return;
    void loadLazy(activeView, false);
  }, [activeView, lazyViews, lazyLoading, loadLazy]);

  useEffect(() => {
    // A provider switch can remove the selected module; follow the first
    // module it does have instead of rendering an empty page.
    if (tab && views.length > 0 && !views.some((view) => view.id === tab)) setTab(null);
  }, [views, tab]);

  const activeMeta = activeView ? moduleOf(activeView) : null;
  const searchPlaceholder = activeMeta ? moduleMeta(activeMeta).searchPlaceholder : t`搜索`;
  // A module that can only refresh by asking the runtime to reread its config
  // declares it; the topbar refresh then runs that action instead of a scan,
  // so the page keeps one refresh control with one meaning.
  const activeReloads = Boolean(activeView && moduleHasAction(activeView, 'reload-mcp'));
  const reloadPending = ext.pending.has(MCP_RELOAD_PENDING_KEY);
  // One refresh control, three ways to answer it: a declared reload action, a
  // lazy module reread, or a forced overview scan. All three keep the button
  // disabled and the icon spinning while the request is in flight.
  const refreshBusy = !activeView
    ? false
    : activeReloads
      ? reloadPending
      : lazyIds.has(activeView.id)
        ? lazyLoading === activeView.id
        : ext.pending.has(SCAN_PENDING_KEY);
  const runRefresh = () => {
    if (!activeView) return;
    if (activeReloads) {
      void ext.reloadMcp();
      return;
    }
    const target = declaredViews.find((view) => view.id === activeView.id) ?? activeView;
    if (lazyIds.has(activeView.id)) void loadLazy(target, true);
    else ext.refresh(activeView.id);
  };
  const toggleSearch = () => {
    setSearchOpen((open) => {
      // Closing drops the filter with the field, so the list never comes back
      // filtered by a search the user can no longer see.
      if (open) setQuery('');
      return !open;
    });
  };
  const changeProvider = (next: AgentBackend) => {
    if (next === selected) return;
    setSelected(next);
    // Each runtime keeps its own module: switching back restores it.
    setTab(tabsRef.current[next] ?? null);
    setQuery('');
    persistPrefs(next);
  };

  const pageProps: ModulePageProps | null =
    snapshot && activeView
      ? {
          view: activeView,
          backend: selected,
          modules: views,
          readOnly: snapshot.readOnly,
          query,
          pending: ext.pending,
          onToggle: ext.toggle,
          onUninstall: ext.uninstall,
          onWriteMcp: ext.writeMcp,
          onRemoveMcp: ext.removeMcp,
          onToast,
        }
      : null;

  const page = (() => {
    if (!pageProps || !activeView) return null;
    if (activeView.kind === 'plugins') return <PluginsPage {...pageProps} />;
    if (activeView.kind === 'skills') return <SkillsPage {...pageProps} />;
    if (activeView.kind === 'hooks') return <HooksPage {...pageProps} />;
    if (activeView.kind === 'mcp') return <McpPage {...pageProps} />;
    return <GenericModulePage view={activeView} query={query} />;
  })();

  // The runtime is the page's context, not a page: one dropdown carries it on
  // the desktop toolbar and as an icon in the phone header, while the module
  // tabs below stay the navigation.
  const runtimeOptions = providers.map((item) => ({
    value: item,
    label: backendName(item),
    // The phone header has room for the mark alone, so it carries the
    // button-sized logo; the desktop dropdown names the runtime next to it.
    // This is a runtime picker, not a content list: the brand colours are what
    // tell the runtimes apart, so both sizes use the brand mark.
    icon: <EngineMark backend={item} size={phone ? 20 : 14} variant="brand" />,
  }));
  const chooseRuntime = (next: string) => {
    const backend = providers.find((item) => item === next);
    if (backend) changeProvider(backend);
  };

  return (
    <div className="extensions-view">
      {phone && (
        <MobileRootHeader
          title={t`扩展`}
          leading={
            providers.length > 1 ? (
              <Select
                value={selected}
                options={runtimeOptions}
                onChange={chooseRuntime}
                label={t`运行时：${backendName(selected)}`}
                iconOnly
              />
            ) : undefined
          }
          actions={
            <>
              <button
                type="button"
                className={`mobile-head-btn${searchOpen ? ' active' : ''}`}
                aria-label={t`搜索扩展`}
                aria-expanded={searchOpen}
                onClick={toggleSearch}
              >
                <SearchIcon size={20} />
              </button>
              {activeView ? (
                <button
                  type="button"
                  className="mobile-head-btn"
                  aria-label={activeReloads ? t`重新加载 MCP` : t`刷新 ${viewLabel(activeView)}`}
                  disabled={refreshBusy}
                  onClick={runRefresh}
                >
                  <RefreshIcon size={20} className={refreshBusy ? 'ext-spin' : undefined} />
                </button>
              ) : (
                <span className="mobile-head-btn ext-head-btn-empty" aria-hidden="true" />
              )}
            </>
          }
        />
      )}

      <div className="ext-topbar">
        <div className="ext-topbar-inner">
          {phone && searchOpen && (
            <div className="ext-topbar-search">
              <ExtSearch value={query} onChange={setQuery} placeholder={searchPlaceholder} autoFocus />
            </div>
          )}
          {!phone && providers.length > 1 && (
            <Select value={selected} options={runtimeOptions} onChange={chooseRuntime} label={t`运行时`} large />
          )}
          {snapshot ? (
            <SegmentedTabs
              large={!phone}
              items={tabs}
              value={activeTab ?? ''}
              onChange={(next) => {
                setTab(next);
                setQuery('');
                tabsRef.current = { ...tabsRef.current, [selected]: next };
                persistPrefs(rememberedRef.current);
              }}
              label={t`扩展分类`}
            />
          ) : (
            <div className={`hm-segmented${phone ? '' : ' large'} ext-tabs-skeleton`} aria-hidden="true">
              {[0, 1, 2, 3].map((index) => (
                <Skeleton
                  key={index}
                  width={phone ? undefined : [62, 62, 58, 64][index]}
                  height={phone ? 44 : 32}
                  radius={8}
                />
              ))}
            </div>
          )}
          {!phone && (
            <div className="ext-topbar-tools">
              <div className="ext-topbar-search">
                <ExtSearch value={query} onChange={setQuery} placeholder={searchPlaceholder} large />
              </div>
              {activeView ? (
                <Tip
                  text={
                    activeReloads ? t`重新加载 MCP：让运行时重读配置，不改动文件` : t`刷新 ${viewLabel(activeView)}`
                  }
                >
                  <Button
                    variant="icon"
                    className="ext-topbar-refresh"
                    aria-label={activeReloads ? t`重新加载 MCP` : t`刷新 ${viewLabel(activeView)}`}
                    disabled={refreshBusy}
                    onClick={runRefresh}
                  >
                    <RefreshIcon size={15} className={refreshBusy ? 'ext-spin' : undefined} />
                  </Button>
                </Tip>
              ) : (
                <span className="ext-topbar-refresh ext-refresh-empty" aria-hidden="true" />
              )}
            </div>
          )}
        </div>
      </div>

      <div className="ext-body">
        {!snapshot && ext.error && (
          <div className="ext-error-wrap">
            <div className="costs-error" role="alert">
              <strong>{t`加载失败`}</strong>
              <span>{ext.error}</span>
              <Button size="sm" onClick={() => void ext.refresh()}>
                {t`重试`}
              </Button>
            </div>
          </div>
        )}

        {!snapshot ? (
          ext.error ? null : (
            <ExtensionsSkeleton kind={tab ?? 'plugins'} label={t`正在加载扩展…`} />
          )
        ) : !snapshot.available ? (
          <div className="ext-error-wrap">
            <div className="costs-error" role="alert">
              <strong>{t`无法读取 ${backendName(selected)} 的扩展`}</strong>
              <span>{snapshot.unavailableReason ?? t`这个运行时暂时不可用`}</span>
              <Button size="sm" onClick={() => void ext.refresh()}>
                {t`重试`}
              </Button>
            </div>
          </div>
        ) : activeView && lazyIds.has(activeView.id) && !(activeView.id in lazyViews) ? (
          <ExtensionsSkeleton kind={activeView.kind} label={t`正在加载 ${viewLabel(activeView)}…`} />
        ) : (
          page
        )}
      </div>
    </div>
  );
}

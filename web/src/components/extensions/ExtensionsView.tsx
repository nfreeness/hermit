import { useState } from 'react';
import type { ProjectInfo } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { MobileRootHeader } from '../mobile/MobileShell';
import { t } from '@lingui/core/macro';
import { ExtSearch, moduleMeta, moduleTabs, type ExtPageContext, type ExtensionModule } from './shared';
import { useExtensionsData } from './useExtensionsData';
import { PluginsPage } from './PluginsPage';
import { SkillsPage } from './SkillsPage';
import { HooksPage } from './HooksPage';
import { McpPage } from './McpPage';

interface Props {
  /** Bumped when another client writes Claude Code settings. */
  revision: number;
  /** Sidebar projects; the overview's project groups are derived from them. */
  projects: ProjectInfo[];
  onToast: (message: string) => void;
  /** Phone root page: a compact navigation bar owns the title. */
  phone?: boolean;
}

/**
 * The shell around the four extension modules. It owns the fixed overview scan
 * and the write queue; each module below it groups entries by global, built-in
 * and project instead of asking for a scope first.
 */
export function ExtensionsView({ revision, projects, onToast, phone = false }: Props) {
  const [tab, setTab] = useState<ExtensionModule>('plugins');
  const [query, setQuery] = useState('');
  const projectsKey = projects.map((project) => `${project.path}\u0000${project.name}`).join('\u0001');
  const ext = useExtensionsData({ revision, projectsKey, onToast });

  const meta = moduleMeta(tab);

  const pageContext: ExtPageContext | null = ext.overview
    ? {
        overview: ext.overview,
        title: meta.title,
        subtitle: meta.subtitle,
        query,
        pending: ext.pending,
        onToggle: ext.toggle,
        onUninstall: ext.uninstall,
        onToast,
      }
    : null;

  return (
    <div className="extensions-view">
      {phone && <MobileRootHeader title={t`扩展`} />}

      <div className="ext-topbar">
        <div className="ext-topbar-inner">
          <SegmentedTabs
            items={moduleTabs()}
            value={tab}
            onChange={(next) => {
              setTab(next);
              setQuery('');
            }}
            label={t`扩展分类`}
          />
          <div className="ext-topbar-search">
            <ExtSearch value={query} onChange={setQuery} placeholder={meta.searchPlaceholder} />
          </div>
        </div>
      </div>

      <div className="ext-body">
        {ext.error && (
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

        {!pageContext ? (
          ext.error ? null : (
            <div className="costs-loading">
              <span className="costs-spinner" />
              {t`正在加载 Claude Code 配置…`}
            </div>
          )
        ) : (
          <>
            {tab === 'plugins' && <PluginsPage {...pageContext} />}
            {tab === 'skills' && <SkillsPage {...pageContext} />}
            {tab === 'hooks' && <HooksPage {...pageContext} />}
            {tab === 'mcp' && <McpPage {...pageContext} />}
          </>
        )}
      </div>
    </div>
  );
}

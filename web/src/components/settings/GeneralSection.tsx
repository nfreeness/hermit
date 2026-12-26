import { useState } from 'react';
import type {
  DisplayPreferences,
  ProjectInfo,
  ProjectMerge,
  ProjectVisibility,
  TimelineDetail,
} from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { ArrowLeftIcon } from '../Icons';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { i18n, type AppLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/LocaleProvider';
import { SettingSwitch } from './SettingSwitch';
import { SettingNavRow, SettingPicker } from './SettingRows';
import { projectForPath } from '../../utils/projectPaths';
import { t } from '@lingui/core/macro';

const LOCALE_LABELS: Record<AppLocale, string> = {
  'zh-CN': '简体中文',
  en: 'English',
  'zh-TW': '繁體中文（台灣）',
};

/** Menu order follows the locale code alphabetically; the protocol enum keeps its own order. */
const LOCALE_MENU_ORDER: readonly AppLocale[] = ['en', 'zh-CN', 'zh-TW'];

function buildTimelineItems() {
  return [
    { id: 'concise', label: t`简洁` },
    { id: 'standard', label: t`标准` },
    { id: 'detailed', label: t`详细` },
  ] as const satisfies readonly { id: TimelineDetail; label: string }[];
}

let TIMELINE_ITEMS = buildTimelineItems();
i18n.on('change', () => {
  TIMELINE_ITEMS = buildTimelineItems();
});

interface Props {
  /** Phone settings: the sidebar surface reads as the session list. */
  mobile?: boolean;
  display: DisplayPreferences;
  onChange: (patch: Partial<DisplayPreferences>) => void;
  projectVisibility: ProjectVisibility;
  onProjectVisibility: (value: ProjectVisibility) => void;
  projects: ProjectInfo[];
  projectMerges: ProjectMerge[];
  onUnmergeProject: (from: string) => void;
}

export function GeneralSection({
  mobile = false,
  display,
  onChange,
  projectVisibility,
  onProjectVisibility,
  projects,
  projectMerges,
  onUnmergeProject,
}: Props) {
  const [mergedPane, setMergedPane] = useState(false);
  const { locale, setLocale } = useLocale();
  const projectName = (projectPath: string): string =>
    projectForPath(projects, projectPath)?.name ?? projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
  const folderName = (projectPath: string): string => projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;

  if (mergedPane) {
    return (
      <div className="settings-section">
        <div className="settings-subpage-head">
          <button
            type="button"
            className="settings-back"
            onClick={() => setMergedPane(false)}
            aria-label={t`返回通用设置`}
          >
            <ArrowLeftIcon size={17} />
          </button>
          <h2>{t`已合并的项目`}</h2>
        </div>
        <p className="settings-section-desc">{t`会话和费用显示在目标项目下。取消合并后执行目录不变。`}</p>
        <div className="settings-card">
          {projectMerges.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-label">
                <div>{t`暂无合并的项目`}</div>
                <p>{t`在项目菜单中合并项目。`}</p>
              </div>
            </div>
          ) : (
            projectMerges.map((merge) => (
              <div className="settings-row" key={merge.from}>
                <div className="settings-row-label">
                  <Tip text={merge.from} side="top" wide>
                    <div>
                      {folderName(merge.from)} → {projectName(merge.to)}
                    </div>
                  </Tip>
                  <p>{merge.from}</p>
                </div>
                <Button variant="ghost" size="sm" onClick={() => onUnmergeProject(merge.from)}>
                  {t`取消合并`}
                </Button>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>{t`通用`}</h2>
      </header>

      <div className="settings-card">
        <SettingPicker
          label={t`界面语言`}
          value={locale}
          options={LOCALE_MENU_ORDER.map((locale) => ({
            value: locale,
            label: LOCALE_LABELS[locale],
          }))}
          onChange={(next) => setLocale(next as AppLocale)}
        />
      </div>

      <h3 className="settings-subhead">{t`对话`}</h3>
      <div className="settings-card">
        <div className="settings-row settings-stacked-row">
          <div className="settings-row-label">
            <div>{t`工作步骤展示`}</div>
            <p>{t`选择工作步骤默认展开的程度`}</p>
          </div>
          <SegmentedTabs
            items={TIMELINE_ITEMS}
            value={display.timeline}
            onChange={(timeline) => onChange({ timeline })}
            label={t`工作步骤展示`}
          />
        </div>
        <SettingSwitch
          checked={display.foldedReplies === 'all'}
          label={t`保留全部回复`}
          description={t`工作步骤收起后保留所有助手回复；关闭时只保留最终回答。`}
          onChange={(next) => onChange({ foldedReplies: next ? 'all' : 'final' })}
        />
        <SettingSwitch
          checked={display.showInternalEvents}
          label={t`内部事件`}
          description={t`显示队列、模式切换、文件历史和附件。`}
          onChange={(next) => onChange({ showInternalEvents: next })}
        />
      </div>

      <h3 className="settings-subhead">{mobile ? t`会话列表` : t`主侧栏`}</h3>
      <div className="settings-card">
        <SettingSwitch
          checked={display.sidebarRuntimeIcons}
          label={t`显示运行时图标`}
          description={mobile ? t`关闭后收起图标列。` : t`关闭后隐藏会话行图标。`}
          onChange={(next) => onChange({ sidebarRuntimeIcons: next })}
        />
      </div>

      <h3 className="settings-subhead">{t`项目`}</h3>
      <div className="settings-card">
        <SettingSwitch
          checked={projectVisibility === 'all'}
          label={t`显示自动发现的项目`}
          description={t`关闭后只显示手动添加的项目。`}
          onChange={(next) => onProjectVisibility(next ? 'all' : 'manual')}
        />
        {projectMerges.length > 0 && (
          <SettingNavRow
            label={t`已合并的项目`}
            value={t`${projectMerges.length} 个项目`}
            onClick={() => setMergedPane(true)}
          />
        )}
      </div>
    </div>
  );
}

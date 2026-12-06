import { useEffect, useState } from 'react';
import type {
  DisplayPreferences,
  FoldedReplies,
  ProjectInfo,
  ProjectMerge,
  ProjectVisibility,
  TimelineDetail,
} from '@hermit/protocol';
import { api, type DevStatus } from '../../api';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { ArrowLeftIcon, ChevronRight } from '../Icons';
import { cachedDevStatus, loadDevStatus, rememberDevStatus } from '../../dev-status';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Select } from '../ui/Select';
import { i18n, type AppLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/LocaleProvider';
import { SettingSwitch } from './SettingSwitch';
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
  display: DisplayPreferences;
  onChange: (patch: Partial<DisplayPreferences>) => void;
  projectVisibility: ProjectVisibility;
  onProjectVisibility: (value: ProjectVisibility) => void;
  projects: ProjectInfo[];
  projectMerges: ProjectMerge[];
  onUnmergeProject: (from: string) => void;
}

/**
 * The dev-only data-directory switch. A production server answers 404, which
 * is also how the section decides not to render.
 */
function useDevStatus(): [DevStatus | null, (shareData: boolean) => void] {
  // Seeded from the boot-time read: when it already landed, the dev card is
  // part of the first paint instead of expanding in after the page mounts.
  const [dev, setDev] = useState<DevStatus | null>(() => cachedDevStatus());

  useEffect(() => {
    let live = true;
    void loadDevStatus({ refresh: true }).then((status) => {
      if (live) setDev(status);
    });
    return () => {
      live = false;
    };
  }, []);

  const setShareData = (shareData: boolean) => {
    const current = dev;
    if (!current) return;
    setDev({ ...current, shareData });
    void api
      .setDev(shareData)
      .then((status) => {
        rememberDevStatus(status);
        setDev(status);
      })
      .catch(() => setDev(current));
  };

  return [dev, setShareData];
}

export function GeneralSection({
  display,
  onChange,
  projectVisibility,
  onProjectVisibility,
  projects,
  projectMerges,
  onUnmergeProject,
}: Props) {
  const [dev, setShareData] = useDevStatus();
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
        <div className="settings-row">
          <div className="settings-row-label">
            <div>{t`界面语言`}</div>
          </div>
          <Select
            value={locale}
            options={LOCALE_MENU_ORDER.map((locale) => ({
              value: locale,
              label: LOCALE_LABELS[locale],
            }))}
            onChange={(next) => setLocale(next as AppLocale)}
            label={t`界面语言`}
          />
        </div>
      </div>

      <h3 className="settings-subhead">{t`对话`}</h3>
      <div className="settings-card">
        <div className="settings-row">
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
        <div className="settings-row">
          <div className="settings-row-label">
            <div>{t`收起后显示的回复`}</div>
            <p>{t`工作步骤收起后，保留哪些助手回复`}</p>
          </div>
          <Select
            value={display.foldedReplies}
            options={[
              { value: 'final', label: t`仅最终回答` },
              { value: 'all', label: t`全部回复` },
            ]}
            onChange={(next) => onChange({ foldedReplies: next as FoldedReplies })}
            label={t`收起后显示的回复`}
          />
        </div>
        <SettingSwitch
          checked={display.showInternalEvents}
          label={t`内部事件`}
          description={t`显示队列、模式切换、文件历史和附件。`}
          onChange={(next) => onChange({ showInternalEvents: next })}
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
          <button type="button" className="settings-row settings-row-button" onClick={() => setMergedPane(true)}>
            <div className="settings-row-label">
              <div>{t`已合并的项目`}</div>
            </div>
            <span className="settings-row-value">
              {t`${projectMerges.length} 个项目`}
              <ChevronRight size={16} />
            </span>
          </button>
        )}
      </div>

      {dev && (
        <>
          <h3 className="settings-subhead">{t`开发环境`}</h3>
          <div className="settings-card">
            <SettingSwitch
              checked={dev.shareData}
              label={t`共用正式环境数据`}
              description={t`读取 ~/.hermit-ai 中的项目、偏好与附件；令牌、进程和运行状态仍独立。`}
              onChange={setShareData}
              disabled={dev.overriddenByEnv}
            />
            <div className="settings-row">
              <div className="settings-row-label">
                <div>{t`当前数据目录`}</div>
              </div>
              <div className="settings-value mono">{dev.dataDir}</div>
            </div>
            {dev.overriddenByEnv && (
              <div className="settings-hint">
                <span>{t`数据目录由 HERMIT_DATA_DIR 指定，此开关不生效。`}</span>
              </div>
            )}
            {!dev.overriddenByEnv && dev.restartRequired && (
              <div className="settings-hint">
                <span>{t`已保存，重启 pnpm dev 后生效；重开窗口不算重启。`}</span>
              </div>
            )}
            {dev.applied && (
              <div className="settings-hint">
                <span>{t`与正式实例同时运行时，置顶、归档等状态可能互相覆盖。`}</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

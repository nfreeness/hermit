import type { ProjectInfo, SessionSummary } from '@hermit/protocol';
import { ArchiveIcon, ArchiveRestoreIcon, TrashIcon } from '../Icons';
import { RowMenu } from '../ui/RowMenu';
import { formatDayLabel } from '../../utils/time';
import { projectMembership } from '../../utils/projectPaths';
import { useServerClock } from '../../state/serverClock';
import { useSessionStructureVersion } from '../../state/clientStoreHooks';
import { useClientStores } from '../../state/clientStoreContext';
import { t } from '@lingui/core/macro';

interface Props {
  projects: ProjectInfo[];
  /** No list has loaded yet; an empty state here would be a lie. */
  loading?: boolean;
  onOpen: (session: SessionSummary) => void;
  onRestore: (session: SessionSummary) => void;
  onDelete: (session: SessionSummary) => void;
}

function formatArchivedAt(value: string | undefined): string {
  return formatDayLabel(value);
}

/**
 * Settings tab for archived conversations. The sidebar no longer lists them;
 * this is the one place to find, restore or delete them.
 */
export function ArchivedSection({ projects, loading = false, onOpen, onRestore, onDelete }: Props) {
  useServerClock();
  useSessionStructureVersion();
  const sessionStore = useClientStores().sessions;
  const projectNames = projectMembership(projects);
  const archived = sessionStore
    .getStructureSnapshot()
    .filter((session) => session.archivedAt)
    .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>{t`归档`}</h2>
        <p>{t`归档只从主侧栏收起，记录和文件历史保留。`}</p>
      </header>

      {archived.length === 0 ? (
        loading ? (
          <div className="settings-empty">
            <span className="settings-empty-icon">
              <ArchiveIcon size={18} />
            </span>
            <div>
              <strong>{t`正在加载会话…`}</strong>
              <p>{t`索引完成后会列出归档会话。`}</p>
            </div>
          </div>
        ) : (
          <div className="settings-empty">
            <span className="settings-empty-icon">
              <ArchiveIcon size={18} />
            </span>
            <div>
              <strong>{t`暂无归档会话`}</strong>
              <p>{t`在会话的更多操作中归档。`}</p>
            </div>
          </div>
        )
      ) : (
        <div className="settings-card">
          {archived.map((session) => {
            const projectName =
              projectNames.get(session.projectPath)?.name ??
              session.projectPath.split('/').filter(Boolean).pop() ??
              session.projectPath;
            const archivedAt = formatArchivedAt(session.archivedAt);
            return (
              <div className="settings-row archived-row" key={session.id}>
                <button
                  type="button"
                  className="archived-open"
                  onClick={() => onOpen(session)}
                  aria-label={t`打开：${session.title}`}
                >
                  <ArchiveIcon size={15} className="archived-icon" />
                  <span className="archived-text">
                    <span className="archived-title">{session.title}</span>
                    <span className="archived-meta">
                      {projectName}
                      {archivedAt ? t` · 归档于 ${archivedAt}` : ''}
                    </span>
                  </span>
                </button>
                <div className="archived-actions">
                  <RowMenu
                    label={t`${session.title} 的更多操作`}
                    items={[
                      {
                        key: 'restore',
                        label: t`取消归档`,
                        icon: <ArchiveRestoreIcon size={15} />,
                        onSelect: () => onRestore(session),
                      },
                      {
                        key: 'delete',
                        label: t`删除`,
                        icon: <TrashIcon size={15} />,
                        danger: true,
                        onSelect: () => onDelete(session),
                      },
                    ]}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

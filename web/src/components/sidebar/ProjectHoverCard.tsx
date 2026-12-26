import { t } from '@lingui/core/macro';
import { FolderIcon, MessageIcon } from '../Icons';

interface Props {
  name: string;
  /** Sessions visible under this project in the sidebar (pinned/archived excluded). */
  sessionCount: number;
  /** Display path, already home-abbreviated when possible. */
  path: string;
}

/**
 * One project-row hover card: project name, its visible session count, a
 * divider and the folder path. The row stays one line; the card carries the
 * detail.
 */
export function ProjectHoverCard({ name, sessionCount, path }: Props) {
  return (
    <div className="project-card">
      <div className="project-card-title">
        <FolderIcon size={13} aria-hidden="true" />
        <span>{name}</span>
      </div>
      <div className="project-card-count">
        <MessageIcon size={13} aria-hidden="true" />
        <span>{t`${sessionCount.toString()} 个会话`}</span>
      </div>
      <div className="project-card-divider" aria-hidden="true" />
      <div className="project-card-path">
        <FolderIcon size={12} aria-hidden="true" />
        <span>{path}</span>
      </div>
    </div>
  );
}

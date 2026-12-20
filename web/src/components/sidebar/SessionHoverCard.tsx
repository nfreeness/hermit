import { FolderIcon } from '../Icons';
import { formatRelativeTime } from '../../utils/time';
import type { SessionCardStatus } from './sessionCard';

interface Props {
  title: string;
  projectName: string;
  updatedAt: string;
  status: SessionCardStatus;
}

/**
 * One sentence-row hover card: the full title, the project name only (never
 * the path), when the row last changed and its current status. The row itself
 * stays one line; the card carries the detail.
 */
export function SessionHoverCard({ title, projectName, updatedAt, status }: Props) {
  return (
    <div className="session-card">
      <div className="session-card-title">{title}</div>
      {projectName ? (
        <div className="session-card-project">
          <FolderIcon size={12} aria-hidden="true" />
          <span>{projectName}</span>
        </div>
      ) : null}
      <div className="session-card-time">{formatRelativeTime(updatedAt)}</div>
      <div className={`session-card-status${status.tone === 'running' ? ' running' : ''}`}>
        <span className={`session-card-dot ${status.tone}`} aria-hidden="true" />
        <span>{status.label}</span>
      </div>
    </div>
  );
}

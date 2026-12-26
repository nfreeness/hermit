import type { AgentBackend, SessionActivity } from '@hermit/protocol';
import { FolderIcon } from '../Icons';
import { EngineMark } from '../EngineMark';
import { formatRelativeTime } from '../../utils/time';
import { sessionCardBody, type SessionCardStatus } from './sessionCard';

interface Props {
  title: string;
  backend?: AgentBackend | null;
  projectName: string;
  updatedAt: string;
  status: SessionCardStatus;
  preview?: string;
  activity?: SessionActivity;
}

/**
 * One sentence-row hover card: a one-line title (ellipsis when long), when it
 * last changed, one two-line extraction of the last reply or current
 * reply/step, then the project name only (never the path) and the current
 * status. The row itself stays one line; the card carries the detail.
 */
export function SessionHoverCard({ title, backend, projectName, updatedAt, status, preview, activity }: Props) {
  const body = sessionCardBody({ preview, activity });
  return (
    <div className="session-card">
      <div className="session-card-head">
        <div className="session-card-title">
          <EngineMark backend={backend} size={14} variant="brand" />
          <span className="session-card-title-text">{title}</span>
        </div>
        <div className="session-card-time">{formatRelativeTime(updatedAt)}</div>
      </div>
      {body ? <div className={`session-card-body${body.live ? ' live' : ''}`}>{body.text}</div> : null}
      {body ? <div className="session-card-divider" /> : null}
      <div className="session-card-meta">
        {projectName ? (
          <div className="session-card-project">
            <FolderIcon size={12} aria-hidden="true" />
            <span>{projectName}</span>
          </div>
        ) : null}
        <div className={`session-card-status${status.tone === 'running' ? ' running' : ''}`}>
          <span className={`session-card-dot ${status.tone}`} aria-hidden="true" />
          <span>{status.label}</span>
        </div>
      </div>
    </div>
  );
}

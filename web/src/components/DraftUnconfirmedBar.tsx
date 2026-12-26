import { t } from '@lingui/core/macro';
import type { SessionSummary } from '@hermit/protocol';
import type { DraftUnconfirmedReason } from '../state/draftRun';
import { Button } from './ui/Button';

export interface DraftUnconfirmedState {
  runId: string;
  reason: DraftUnconfirmedReason;
  code?: string;
}

interface Props {
  state: DraftUnconfirmedState;
  checking: boolean;
  /** Same-project candidates, listed on phones where the sidebar is hidden. */
  candidates: readonly SessionSummary[];
  showCandidates: boolean;
  onRecheck: () => void;
  onRestore: () => void;
  onOpenCandidate: (session: SessionSummary) => void;
}

/**
 * Persistent inline notice inside an optimistic draft whose run disappeared:
 * the content stays in the draft, and the user chooses to recheck, put it
 * back into the composer, or open a candidate session. Never auto-restores.
 */
export function DraftUnconfirmedBar({
  state,
  checking,
  candidates,
  showCandidates,
  onRecheck,
  onRestore,
  onOpenCandidate,
}: Props) {
  return (
    <div className="draft-unconfirmed" role="status" aria-live="polite" data-draft-unconfirmed={state.reason}>
      <div className="draft-unconfirmed-copy">
        <div className="draft-unconfirmed-title">{t`上一条消息尚未确认进入哪个会话`}</div>
        <div className="draft-unconfirmed-hint">{t`内容仍保留在草稿中。可以重新检查，或把内容放回输入框。`}</div>
      </div>
      <div className="draft-unconfirmed-actions">
        <Button variant="ghost" size="sm" disabled={checking} onClick={onRecheck}>
          {checking ? t`检查中…` : t`重新检查`}
        </Button>
        <Button variant="ghost" size="sm" onClick={onRestore}>
          {t`放回输入框`}
        </Button>
      </div>
      {showCandidates && candidates.length > 0 && (
        <div className="draft-unconfirmed-candidates">
          <div className="draft-unconfirmed-candidates-label">{t`同项目下的最近会话`}</div>
          <div className="draft-unconfirmed-candidate-list">
            {candidates.map((session) => (
              <Button key={session.id} variant="ghost" size="sm" onClick={() => onOpenCandidate(session)}>
                {session.title || t`未命名会话`}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

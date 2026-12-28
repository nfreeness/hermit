import { t } from '@lingui/core/macro';
import type { SessionSummary } from '@hermit/protocol';
import type { DraftUnconfirmedReason } from '../state/draftRun';
import { Button } from './ui/Button';
import { Notice } from './ui/Notice';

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
    <div className="draft-unconfirmed" data-draft-unconfirmed={state.reason}>
      <Notice
        tone="warning"
        actions={[
          { label: checking ? t`检查中…` : t`重新检查`, disabled: checking, onClick: onRecheck },
          { label: t`放回输入框`, onClick: onRestore },
        ]}
      >
        {t`上一条消息未确认，内容已保留`}
      </Notice>
      {showCandidates && candidates.length > 0 && (
        <div className="draft-unconfirmed-candidates">
          <div className="draft-unconfirmed-candidates-label">{t`同项目下的最近会话`}</div>
          <div className="draft-unconfirmed-candidate-list">
            {candidates.map((session) => (
              <Button key={session.id} variant="quiet" size="sm" onClick={() => onOpenCandidate(session)}>
                {session.title || t`未命名会话`}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

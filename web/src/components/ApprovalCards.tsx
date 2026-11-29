import { useState } from 'react';
import type { ApprovalRequest } from '@hermit/protocol';
import { CheckIcon, PlanIcon, TargetIcon, XIcon } from './Icons';
import { Markdown } from './Markdown';
import { t } from '@lingui/core/macro';

function planOptionLabel(mode: string): string {
  switch (mode) {
    case 'bypassPermissions':
      return t`批准并继续全部放行`;
    case 'auto':
      return t`批准并使用 Auto 模式`;
    case 'acceptEdits':
      return t`批准并自动接受编辑`;
    default:
      return t`批准并手动批准编辑`;
  }
}

function ApprovalCard({
  approval,
  onAnswer,
}: {
  approval: ApprovalRequest;
  onAnswer: (approvalId: string, approved: boolean, message?: string, optionId?: string) => void;
}) {
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const plan = approval.kind === 'plan';
  const condition = approval.payload.condition ?? '';
  const planText = approval.payload.plan ?? '';
  const primary = plan ? approval.options?.find((option) => option.id === 'primary') : undefined;
  const secondary = plan ? approval.options?.find((option) => option.id === 'secondary') : undefined;

  return (
    <div className={`approval-card approval-${approval.kind}`}>
      <div className="approval-head">
        <span className="approval-icon">{plan ? <PlanIcon size={16} /> : <TargetIcon size={15} />}</span>
        <span className="approval-title">{plan ? t`计划` : t`Claude 提议一个目标`}</span>
        <span className="approval-tag">{plan ? t`待批准` : t`目标`}</span>
      </div>

      {plan ? (
        <div className="approval-body plan-body hm-scroll-auto">
          {planText ? (
            <Markdown text={planText} />
          ) : (
            <div className="empty-hint">{t`计划内容为空，请查看对话中的计划。`}</div>
          )}
          {approval.payload.planFilePath && <div className="approval-file">{approval.payload.planFilePath}</div>}
        </div>
      ) : (
        <div className="approval-condition">{condition || t`（未提供目标条件）`}</div>
      )}

      {feedbackOpen && (
        <textarea
          className="approval-feedback"
          rows={2}
          value={feedback}
          autoFocus
          placeholder={plan ? t`告诉 Claude 需要修改什么（可选）` : t`拒绝原因（可选）`}
          onChange={(event) => setFeedback(event.target.value)}
        />
      )}

      <div className="approval-actions">
        <button
          className="btn-ghost small"
          onClick={() => {
            if (!feedbackOpen) {
              setFeedbackOpen(true);
              return;
            }
            onAnswer(approval.id, false, feedback.trim() || undefined);
          }}
        >
          {!plan && <XIcon size={13} />}
          {feedbackOpen ? t`确认拒绝` : t`拒绝`}
        </button>
        {secondary && (
          <button className="btn-ghost small" onClick={() => onAnswer(approval.id, true, undefined, 'secondary')}>
            {planOptionLabel(secondary.targetMode)}
          </button>
        )}
        <button
          className="btn-primary small"
          onClick={() => onAnswer(approval.id, true, undefined, plan ? 'primary' : undefined)}
        >
          {!plan && <CheckIcon size={13} />}
          {plan ? (primary ? planOptionLabel(primary.targetMode) : t`批准并执行`) : t`批准目标`}
        </button>
      </div>
    </div>
  );
}

export function ApprovalCards({
  approvals,
  onAnswer,
}: {
  approvals: ApprovalRequest[];
  onAnswer: (approvalId: string, approved: boolean, message?: string, optionId?: string) => void;
}) {
  if (approvals.length === 0) return null;
  return (
    <div className="approval-stack">
      {approvals.map((approval) => (
        <ApprovalCard key={approval.id} approval={approval} onAnswer={onAnswer} />
      ))}
    </div>
  );
}

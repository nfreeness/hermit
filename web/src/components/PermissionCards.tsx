import type { PendingPermission, PermissionPersistScope } from '@hermit/protocol';
import { ToolIcon } from './Icons';
import { backendName } from '../utils/backend';
import { t } from '@lingui/core/macro';
import { i18n } from '../i18n/core';

/** Claude Code names the persistent choice by where the rule lands. */
function buildPersistLabels(): Record<PermissionPersistScope, string> {
  return {
    session: t`本会话总是允许`,
    project: t`本项目总是允许`,
    user: t`始终允许`,
  };
}

let PERSIST_LABELS = buildPersistLabels();
i18n.on('change', () => {
  PERSIST_LABELS = buildPersistLabels();
});

function inputPreview(input: unknown): string {
  try {
    const text = JSON.stringify(input, null, 2);
    if (!text) return '';
    return text.length > 900 ? text.slice(0, 900) + '…' : text;
  } catch {
    return String(input);
  }
}

interface Props {
  permissions: PendingPermission[];
  onAnswer: (requestId: string, allow: boolean, remember: boolean) => void;
}

export function PermissionCards({ permissions, onAnswer }: Props) {
  if (permissions.length === 0) return null;
  return (
    <div className="permission-stack">
      {permissions.slice(0, 3).map((permission) => (
        <div className="permission-card" key={permission.requestId}>
          <div className="permission-head">
            <span className="permission-icon">
              <ToolIcon size={14} />
            </span>
            <span className="permission-title">
              {permission.title || t`${backendName(permission.backend)} 想执行 ${permission.toolName}`}
            </span>
            <span className="permission-tool">{permission.toolName}</span>
          </div>
          <div className="permission-body">
            {permission.description && <div className="permission-desc">{permission.description}</div>}
            {permission.decisionReason && (
              <div className="permission-desc">
                {t`原因：`}
                {permission.decisionReason}
              </div>
            )}
            <pre className="permission-input">{inputPreview(permission.input)}</pre>
          </div>
          <div className="permission-actions">
            <button className="btn-ghost danger small" onClick={() => onAnswer(permission.requestId, false, false)}>
              {t`拒绝`}
            </button>
            <button
              className={permission.canPersistAllow === false ? 'btn-primary small' : 'btn-ghost small'}
              onClick={() => onAnswer(permission.requestId, true, false)}
            >
              {t`允许一次`}
            </button>
            {permission.canPersistAllow !== false && (
              <button className="btn-primary small" onClick={() => onAnswer(permission.requestId, true, true)}>
                {(permission.persistScope ? PERSIST_LABELS[permission.persistScope] : undefined) ?? t`总是允许`}
              </button>
            )}
          </div>
        </div>
      ))}
      {permissions.length > 3 && (
        <div className="permission-more">
          {t`还有`} {permissions.length - 3} {t`个待处理请求`}
        </div>
      )}
    </div>
  );
}

import type { SubagentStatus, SubagentTerminalReason } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { i18n } from '../i18n/core';

/**
 * One label set for subagents and background tasks: both carry the same
 * states, and the chat's inline activity row, the subagents tab and the tasks
 * tab must never name them differently.
 */
function buildStatusLabels(): Record<SubagentStatus, string> {
  return {
    running: t`运行中`,
    completed: t`已完成`,
    failed: t`失败`,
    stopped: t`已停止`,
    unknown: t`状态未知`,
  };
}

export let STATUS_LABEL = buildStatusLabels();
i18n.on('change', () => {
  STATUS_LABEL = buildStatusLabels();
});

/**
 * The settled chip can say more than the status alone: the CLI records an
 * interrupted foreground call as `stopped`, but the reader needs to know the
 * result was never written.
 */
export function statusLabel(status: SubagentStatus, reason?: SubagentTerminalReason): string {
  // A reason only describes an end; a live row must never read "interrupted".
  if (status !== 'running' && reason === 'interrupted') return t`已中断 · 结果未知`;
  return STATUS_LABEL[status];
}

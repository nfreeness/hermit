import type { TurnChanges } from '@hermit/protocol';
import { t } from '@lingui/core/macro';

/**
 * Distinct file paths the changes card lists, counting the main agent and
 * subagents together.
 */
export function turnChangesFileCount(changes: TurnChanges): number {
  return new Set([
    ...changes.files.map((file) => file.path),
    ...(changes.subagents ?? []).flatMap((sub) => sub.files.map((file) => file.path)),
  ]).size;
}

// Tool-routed edits are marked opaque by the transcript, but the card is a
// file summary: naming the tools that may be missing made it read as an error
// instead of a footnote. Other partial reasons still show.
function partialNote(partial: NonNullable<TurnChanges['partial']>): string {
  return partial
    .map((item) => {
      switch (item) {
        case 'opaque-tool':
          return null;
        case 'interrupted':
          return t`本轮被中断，列表可能不完整`;
        case 'binary':
          return t`二进制文件只显示统计`;
        case 'diff-too-large':
          return t`diff 过大，已截断`;
        default:
          return null;
      }
    })
    .filter((note): note is string => note !== null)
    .join(' · ');
}

/**
 * Footer note the changes card renders for a turn. Empty when the card renders
 * nothing (no files) or every partial reason is hidden.
 */
export function turnChangesNote(changes: TurnChanges | undefined): string {
  if (!changes?.partial) return '';
  if (turnChangesFileCount(changes) === 0) return '';
  return partialNote(changes.partial);
}

import { t } from '@lingui/core/macro';

/** Client-side transcript notices rendered as standalone rows. */
export type TranscriptNoticeKey = 'notice:history' | 'notice:interrupt';

/**
 * Localized text of a client-side notice row. Shared by the transcript
 * renderer and the find index so a notice reads and matches the same words
 * whether or not the virtualizer has it mounted.
 */
export function transcriptNoticeText(key: TranscriptNoticeKey): string {
  return key === 'notice:history' ? t`更早的消息已被运行时在压缩时删除，无法显示` : t`上次生成因服务端重启中断`;
}

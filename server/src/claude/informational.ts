import type { NoticeLevel } from '@hermit/protocol';

/**
 * `system/informational` is the CLI's status and hook-feedback channel. The
 * CLI treats `info` as transcript-only; the other levels are rendered in the
 * conversation. Live runs and the transcript parser share this mapping so a
 * notice does not disappear when the run snapshot is replaced by the file.
 */
const LEVELS: Record<string, NoticeLevel> = {
  notice: 'info',
  suggestion: 'info',
  warning: 'warning',
};

export interface InformationalFeedback {
  id: string;
  text: string;
  level: NoticeLevel;
}

export function readInformational(row: Record<string, unknown>): InformationalFeedback | null {
  if (row.type !== 'system' || row.subtype !== 'informational') return null;
  const text = typeof row.content === 'string' ? row.content.trim() : '';
  if (!text) return null;
  const level = typeof row.level === 'string' && Object.hasOwn(LEVELS, row.level) ? LEVELS[row.level] : undefined;
  if (!level) return null;
  const id = typeof row.uuid === 'string' ? row.uuid : '';
  if (!id) return null;
  return { id, text, level };
}

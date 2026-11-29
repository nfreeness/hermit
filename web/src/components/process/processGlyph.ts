import type { ProcessKind } from '../../utils/process';
import type { ProcessActivity } from '../../utils/processActivity';

/**
 * The glyph vocabulary for process surfaces. A glyph is named once here; the
 * header, tool row, reasoning row, task row and plan card all resolve through
 * this table, so the same work cannot pick two different icons.
 */
export type ProcessGlyph =
  | 'thinking'
  | 'terminal'
  | 'bot'
  | 'eye'
  | 'workflow'
  | 'group'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'webSearch'
  | 'webFetch'
  | 'plan'
  | 'question'
  | 'tool';

/** A header asks for the live step's category, a task kind, or the settled group. */
export type ProcessIconKind = ProcessActivity | ProcessKind | 'group';

/** Summary category → glyph. Used by group headers and tool rows. */
export const ACTIVITY_GLYPH: Record<ProcessActivity, ProcessGlyph> = {
  thinking: 'thinking',
  commands: 'terminal',
  read: 'read',
  write: 'write',
  edit: 'edit',
  search: 'search',
  webSearch: 'webSearch',
  webFetch: 'webFetch',
  subagents: 'bot',
  monitor: 'eye',
  workflow: 'workflow',
  plan: 'plan',
  questions: 'question',
  tools: 'tool',
};

/**
 * Task kind → glyph. The two vocabularies name the same work (`agent` /
 * `subagents`, `command` / `task` / `commands`), and both point at one glyph
 * here so a header cannot show a different icon than the row below it.
 */
export const KIND_GLYPH: Record<ProcessKind, ProcessGlyph> = {
  agent: 'bot',
  command: 'terminal',
  task: 'terminal',
  monitor: 'eye',
  workflow: 'workflow',
};

const GLYPH_BY_KIND: Record<ProcessIconKind, ProcessGlyph> = {
  ...ACTIVITY_GLYPH,
  ...KIND_GLYPH,
  group: 'group',
};

/** The glyph for a process header or row. */
export function glyphOf(kind: ProcessIconKind): ProcessGlyph {
  return GLYPH_BY_KIND[kind];
}

import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';
import type { ExportTranslator } from './i18n.js';

export type ToolCategory =
  | 'commands'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'webSearch'
  | 'webFetch'
  | 'subagents'
  | 'plan'
  | 'questions'
  | 'tools';

function basename(value: string): string {
  const clean = value.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export function toolFilePath(name: string, input: unknown): string | null {
  if (!['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return null;
  if (!input || typeof input !== 'object') return null;
  const value = input as Record<string, unknown>;
  const path =
    typeof value.file_path === 'string'
      ? value.file_path
      : typeof value.notebook_path === 'string'
        ? value.notebook_path
        : '';
  return path || null;
}

function pick(input: unknown, key: string): string {
  if (!input || typeof input !== 'object') return '';
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

export function toolTarget(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  switch (name) {
    case 'Bash':
      return pick(input, 'description') || pick(input, 'command');
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = toolFilePath(name, input);
      return path ? basename(path) : '';
    }
    case 'Grep': {
      const path = pick(input, 'path');
      return pick(input, 'pattern') + (path ? `  ${basename(path)}` : '');
    }
    case 'Glob':
      return pick(input, 'pattern');
    case 'Task':
    case 'Agent':
      return pick(input, 'description') || pick(input, 'subagent_type');
    case 'WebFetch':
      return pick(input, 'url');
    case 'WebSearch':
      return pick(input, 'query');
    case 'Skill':
      return pick(input, 'skill');
    default:
      return (
        pick(input, 'description') ||
        pick(input, 'command') ||
        pick(input, 'pattern') ||
        pick(input, 'path') ||
        pick(input, 'url') ||
        pick(input, 'query')
      );
  }
}

export function toolExitCode(name: string, result: string | undefined): number | null {
  if (name !== 'Bash' || !result) return null;
  const firstLine = result.split('\n', 1)[0]?.trim() ?? '';
  const match = /^Exit code (-?\d+)$/.exec(firstLine);
  return match ? Number(match[1]) : null;
}

export function toolVerb(name: string, tr: ExportTranslator): string {
  switch (name) {
    case 'Bash':
    case 'BashOutput':
      return tr.t('toolRun');
    case 'Read':
      return tr.t('toolRead');
    case 'Write':
      return tr.t('toolWrite');
    case 'Edit':
    case 'MultiEdit':
      return tr.t('toolEdit');
    case 'Grep':
      return tr.t('toolSearch');
    case 'Glob':
      return tr.t('toolFind');
    case 'WebFetch':
      return tr.t('toolFetch');
    case 'WebSearch':
      return tr.t('toolWebSearch');
    case 'Task':
    case 'Agent':
      return tr.t('toolSubagent');
    case 'TaskOutput':
      return tr.t('toolWaitSubagent');
    case 'TodoWrite':
    case 'ExitPlanMode':
    case 'mcp__ccd_turn__update_plan':
      return tr.t('toolPlan');
    case 'mcp__ccd_turn__wrap_up':
      return tr.t('toolWrapUp');
    case 'Skill':
      return tr.t('toolSkill');
    case 'NotebookEdit':
      return tr.t('toolNotebookEdit');
    default:
      return name;
  }
}

const PLAIN_BODY_CATEGORIES = new Set<ToolCategory>(['read', 'search', 'webFetch', 'webSearch']);

export function toolPlainBody(name: string, result: string | undefined): boolean {
  return result !== undefined && PLAIN_BODY_CATEGORIES.has(toolCategory(name));
}

export function toolInputText(name: string, input: unknown): string {
  if (name === 'Bash' && typeof input === 'object' && input !== null) {
    const command = (input as Record<string, unknown>).command;
    if (typeof command === 'string' && command.trim() !== '') return command;
  }
  return prettyJson(input);
}

export function toolCategory(name: string): ToolCategory {
  switch (name) {
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return 'commands';
    case 'Read':
      return 'read';
    case 'Write':
      return 'write';
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'edit';
    case 'Grep':
    case 'Glob':
      return 'search';
    case 'WebSearch':
      return 'webSearch';
    case 'WebFetch':
      return 'webFetch';
    case 'Task':
    case 'Agent':
    case 'TaskOutput':
      return 'subagents';
    case 'TodoWrite':
    case 'ExitPlanMode':
    case 'mcp__ccd_turn__update_plan':
      return 'plan';
    case 'AskUserQuestion':
      return 'questions';
    default:
      return 'tools';
  }
}

export function toolRowLabel(name: string, input: unknown, tr: ExportTranslator): string {
  if (name === 'Bash') return toolTarget(name, input) || tr.t('runCommand');
  const target = toolTarget(name, input);
  const verb = toolVerb(name, tr);
  return target ? `${verb} ${target}` : verb;
}

export function prettyJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return '';
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
  } catch {
    return String(value);
  }
}

export function compactNumber(value: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

export function splitToolOmission(text: string): string[] {
  if (!text.includes(TOOL_RESULT_OMISSION_MARKER)) return [text];
  const parts = text
    .split(TOOL_RESULT_OMISSION_MARKER)
    .map((part) => part.replace(/^\n+|\n+$/g, ''))
    .filter((part) => part !== '');
  return parts.length > 0 ? parts : [''];
}

export function thinkingSummary(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed.replaceAll('**', '');
  }
  return '';
}

export function listJoin(parts: readonly string[], locale: string): string {
  return parts.join(locale === 'en' ? ', ' : '、');
}

export function parseQuestionAnswer(raw: string, multiSelect: boolean): string[] {
  return parseRawAnswer(raw, multiSelect).filter((value) => value !== '(no option selected)');
}

function parseRawAnswer(raw: string, multiSelect: boolean): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    // Not a JSON array.
  }
  if (!multiSelect) return [trimmed];
  return trimmed
    .split(/,\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const FREE_TEXT_RE =
  /^(?:其他(?:答案|选项)?|其它(?:答案|选项)?|other|others|something else|その他|기타)(?=$|\s*[（(【[：:，,、.。\-—－…])/i;

export function visibleAskOptions<T extends { label: string }>(options: T[]): T[] {
  return options.filter((option) => !FREE_TEXT_RE.test(option.label.trim()));
}

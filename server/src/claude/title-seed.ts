/**
 * Seed text for Claude Code's native AI title request.
 *
 * A skill invocation is written to the transcript message-first:
 *
 *   <command-message>humanizer</command-message>
 *   <command-name>/humanizer</command-name>
 *   <command-args>检查文案</command-args>
 *
 * The CLI's first-turn title seed parser treats that row as injected context
 * and never asks for a title. Hermit sends the client's own text
 * (`/humanizer 检查文案`), so the control request accepts a plain description:
 * no tags and no leading slash.
 */

const COMMAND_MESSAGE_RE = /<command-message>([\s\S]*?)<\/command-message>/;
const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

/** The CLI refuses a title seed shorter than this. */
const MIN_SEED_LENGTH = 10;
/** Match the CLI's own input ceiling. */
const MAX_SEED_LENGTH = 2000;

export interface SkillInvocation {
  /** Canonical skill name, without the leading slash. */
  name: string;
  args: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A tagged row is only usable when it is nothing but the three command tags. */
function parseTaggedInvocation(text: string): SkillInvocation | null {
  const name = COMMAND_NAME_RE.exec(text)?.[1];
  if (!name) return null;
  const command = name.replace(/^\/+/, '').trim();
  if (!command) return null;
  const args = COMMAND_ARGS_RE.exec(text)?.[1] ?? '';
  const rest = text.replace(COMMAND_MESSAGE_RE, '').replace(COMMAND_NAME_RE, '').replace(COMMAND_ARGS_RE, '').trim();
  if (rest) return null;
  return { name: command, args: oneLine(args) };
}

/**
 * Parse either shape the caller may hold: the client's `/name args` text, or
 * the CLI's message-first tagged row. Name-first tagged rows are left alone —
 * the CLI already titles those itself.
 */
export function parseSkillInvocation(text: string): SkillInvocation | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<command-message>')) return parseTaggedInvocation(trimmed);
  if (trimmed.startsWith('<')) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const name = match[1].replace(/^\/+/, '').trim();
  if (!name) return null;
  return { name, args: oneLine(match[2] ?? '') };
}

/**
 * Build the plain description the CLI's `generate_session_title` control
 * request accepts. Only names in `skills` qualify: a leading slash alone is
 * not evidence of a skill (`/model`, `/clear`, a pasted `/path`, ...).
 */
export function skillTitleSeed(input: {
  text: string;
  skills: ReadonlySet<string>;
  description?: string;
}): string | null {
  const invocation = parseSkillInvocation(input.text);
  if (!invocation || !input.skills.has(invocation.name)) return null;
  const description = input.description ? oneLine(input.description) : '';
  const body = invocation.args
    ? `${invocation.name} ${invocation.args}`
    : description
      ? `${invocation.name} ${description}`
      : `${invocation.name} skill`;
  // Slice by code point so a 2000-character ceiling never splits a surrogate.
  const points = Array.from(body);
  if (points.length < MIN_SEED_LENGTH) return null;
  return points.slice(0, MAX_SEED_LENGTH).join('');
}

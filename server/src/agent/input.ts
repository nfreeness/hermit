import type {
  AgentBackend,
  CommandInfo,
  InputPart,
  InputProfile,
  LoweredInput,
  LowerInputRequest,
  ServerErrorCode,
  SkillRef,
} from '@hermit/protocol';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { fileMentionSegments } from '@hermit/protocol/file-mention';
import { supportsFeature } from './registry.js';

/**
 * The one place a submitted draft becomes what a runtime receives.
 *
 * The composer, the run manager and the queue all ask this module instead of
 * comparing runtime names. The shared rules (`/` = commands and skills, `@` =
 * files and sessions) are global here; everything a runtime differs on is read
 * from its `InputProfile`. Unknown tokens are never errors: they stay exactly
 * as the user typed them.
 *
 * Skills are the only token that changes shape. A runtime that takes native
 * items (Codex) gets `{ kind: 'skill' }` parts and the sigil is removed from
 * the text; a runtime that reads a sigil itself (Claude Code) keeps the text
 * and gets the same parts for validation and display.
 */

/**
 * A Hermit action the panel may offer and the send boundary may enforce. The
 * runtime's own commands come from its capability report; these exist without
 * one, and each names the product feature that must be declared.
 */
interface LocalCommand extends CommandInfo {
  /** Stable code for a runtime that does not declare the feature. */
  unsupportedCode: ServerErrorCode;
  unsupportedMessage: string;
}

const LOCAL_COMMANDS: readonly LocalCommand[] = [
  {
    name: 'compact',
    description: '压缩上下文，保留最近的对话',
    execution: 'server',
    availability: 'palette',
    requires: 'compact',
    unsupportedCode: 'compact_unsupported',
    unsupportedMessage: '这个运行时不支持压缩上下文',
  },
  {
    name: 'goal',
    description: '为目标设置完成条件',
    execution: 'server',
    availability: 'palette',
    requires: 'goal',
    unsupportedCode: 'goal_unsupported',
    unsupportedMessage: '这个运行时不支持目标',
  },
];

function normalized(command: CommandInfo): CommandInfo {
  const { unsupportedCode: _code, unsupportedMessage: _message, ...rest } = command as LocalCommand;
  return rest;
}

/**
 * The panel's command list: what the runtime reported plus Hermit's own
 * actions the runtime can actually execute. A command whose feature is not
 * declared is absent here, so the panel never offers what the send path would
 * refuse.
 */
export function commandsFor(backend: AgentBackend, reported: readonly CommandInfo[]): CommandInfo[] {
  const out = reported.map((command) => ({ ...command }));
  const seen = new Set(out.map((command) => command.name.replace(/^\/+/, '')));
  for (const command of LOCAL_COMMANDS) {
    const name = command.name.replace(/^\/+/, '');
    if (seen.has(name)) continue;
    if (command.requires && !supportsFeature(backend, command.requires)) continue;
    out.push(normalized(command));
  }
  return out;
}

function localCommand(name: string): LocalCommand | null {
  const clean = name.replace(/^\/+/, '');
  return LOCAL_COMMANDS.find((command) => command.name === clean) ?? null;
}

/**
 * The Hermit local command a message starts with, without the slash. Used by
 * the run boundary to tell a runtime mutation (`/goal`, `/compact`) from prompt
 * text before it becomes a chat bubble.
 */
export function localCommandName(text: string): string | null {
  const match = /^\s*\/([A-Za-z0-9][A-Za-z0-9:_-]*)/.exec(text);
  const command = match ? localCommand(match[1] ?? '') : null;
  return command ? command.name.replace(/^\/+/, '') : null;
}

/**
 * Whether a message is the runtime's native `/compact` command. The command
 * word has to end there: `/compact继续` or `/compact。` is ordinary prompt text
 * the runtime sends to the model and writes to the transcript. Shared by the
 * run boundary and the driver so the live-only echo and the actual send agree
 * on one boundary.
 */
export function isCompactCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/.test(text.trim());
}

/**
 * A command the runtime cannot execute, reported before anything reaches the
 * model. Shared by the run manager's boundary and the lowering result so a
 * queued or steered message is refused on the same rule as a direct send.
 */
function unsupportedCommandFor(backend: AgentBackend, text: string): { error: string; code: ServerErrorCode } | null {
  const match = /^\s*\/([A-Za-z0-9][A-Za-z0-9:_-]*)/.exec(text);
  if (!match) return null;
  const command = localCommand(match[1] ?? '');
  if (!command?.requires) return null;
  if (!supportsFeature(backend, command.requires)) {
    return { error: command.unsupportedMessage, code: command.unsupportedCode };
  }
  // A goal command needs a condition. A bare `/goal` is neither a condition
  // for a native runtime (it would hand the command to the model) nor a
  // mutation for a slash runtime (the CLI would merely print the goal status).
  // The composer writes one; this catches the command typed by hand or sent
  // around the UI on every dispatch path.
  if (command.name === 'goal' && /^\/goal\s*$/i.test(text.trim())) {
    return { error: '请填写目标条件', code: 'goal_condition_missing' };
  }
  return null;
}

function cleanName(name: string): string {
  return name.replace(/^\/+/, '');
}

function skillByName(skills: readonly SkillRef[], name: string): SkillRef | null {
  // A repeated name is ambiguous without a path: a structured item would pick
  // one arbitrarily, so the token stays text and the runtime decides.
  const matches = skills.filter((skill) => skill.name === name && skill.enabled !== false);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function commandByName(commands: readonly CommandInfo[], name: string): CommandInfo | null {
  for (const command of commands) {
    if (cleanName(command.name) === name) return command;
    if ((command.aliases ?? []).some((alias) => cleanName(alias) === name)) return command;
  }
  return null;
}

const SLASH_TOKEN = /(^|\s)\/([A-Za-z0-9][A-Za-z0-9:_-]*)/gu;
const DOLLAR_TOKEN = /(^|\s)\$([A-Za-z_][A-Za-z0-9_.:-]*)/gu;

interface ReferenceToken {
  part: InputPart;
  /** A recognized native alias that should not also reach the runtime text. */
  consumesText?: boolean;
}

function commandPart(name: string, start: number, end: number): InputPart {
  return { kind: 'command', name, start, end };
}

function skillPart(skill: SkillRef, name: string, start: number, end: number): InputPart {
  return { kind: 'skill', name, ...(skill.path ? { path: skill.path } : {}), start, end };
}

/**
 * Lower one draft for one runtime. Pure: the caller supplies the inventory it
 * offered; lowering never invents an entry the panel did not have.
 */
export function lowerComposerInput(request: LowerInputRequest): LoweredInput {
  const { draft, runtime, skills } = request;
  const profile: InputProfile = runtime.input;
  const text = draft.text;
  const tokens: ReferenceToken[] = [];

  const addSkill = (name: string, start: number, end: number, consumesText: boolean) => {
    if (tokens.some((token) => token.part.start === start && token.part.end === end)) return;
    const skill = skillByName(skills, name);
    if (!skill) return;
    tokens.push({ part: skillPart(skill, name, start, end), ...(consumesText ? { consumesText: true } : {}) });
  };

  const addCommand = (name: string, start: number, end: number) => {
    const command = commandByName(request.commands, name) ?? localCommand(name);
    if (!command) return;
    tokens.push({ part: commandPart(cleanName(name), start, end) });
  };

  // A new client hands over its parse; otherwise the canonical text is the
  // only source. Either way the inventory decides what is real.
  if (draft.parts && draft.parts.length > 0) {
    for (const part of draft.parts) {
      if (part.kind === 'skill') {
        const skill = skillByName(skills, part.name);
        if (!skill) continue;
        tokens.push({
          part: { ...part, ...(part.path ? {} : skill.path ? { path: skill.path } : {}) },
          ...(profile.skill.fidelity === 'native-item' ? { consumesText: true } : {}),
        });
      } else if (part.kind === 'command') {
        if (commandByName(request.commands, part.name) ?? localCommand(part.name)) tokens.push({ part });
      } else {
        tokens.push({ part });
      }
    }
  } else {
    // Session mentions are canonical and unambiguous; they are parsed first so
    // their `@[` prefix never looks like a file path.
    let sessionCursor = 0;
    for (const segment of sessionReferenceSegments(text)) {
      if (segment.kind !== 'reference') {
        sessionCursor += segment.text.length;
        continue;
      }
      const start = text.indexOf(segment.raw, sessionCursor);
      if (start >= 0) {
        tokens.push({
          part: {
            kind: 'session',
            sessionId: segment.sessionId,
            label: segment.label,
            start,
            end: start + segment.raw.length,
          },
        });
        sessionCursor = start + segment.raw.length;
      }
    }

    // Commands only exist at the start of what the user wrote.
    const leading = /^\s*\/([A-Za-z0-9][A-Za-z0-9:_-]*)/.exec(text);
    const leadingEnd = leading ? leading[0].length : 0;
    let leadingSkill: InputPart | null = null;
    if (leading) {
      const name = leading[1] ?? '';
      const start = leading[0].lastIndexOf('/') + 0;
      const skill = skillByName(skills, name);
      if (skill) {
        leadingSkill = skillPart(skill, name, start, leadingEnd);
        tokens.push({
          part: leadingSkill,
          ...(profile.skill.fidelity === 'native-item' ? { consumesText: true } : {}),
        });
      } else {
        addCommand(name, start, leadingEnd);
      }
    }

    // `/skill` tokens. `/` is the shared panel syntax for commands and skills on
    // every runtime; a profile that only reads the sigil at the line start keeps
    // that rule, one that resolves names itself accepts them anywhere.
    {
      const leadingOnly = profile.skill.leadingOnly;
      for (const match of text.matchAll(SLASH_TOKEN)) {
        const name = match[2] ?? '';
        const offset = (match.index ?? 0) + (match[1] ?? '').length;
        const start = offset;
        const end = offset + 1 + name.length;
        if (leadingOnly && start !== (leading ? leading[0].lastIndexOf('/') : -1)) continue;
        if (leadingOnly && leadingSkill?.kind === 'skill' && leadingSkill.name === name) continue;
        addSkill(name, start, end, profile.skill.fidelity === 'native-item');
      }
    }

    // A runtime's own sigil (`$` for Codex) is honored only when the profile
    // lists it as a native alias. `$HOME`, `$5` and other names that are not in
    // the inventory stay text.
    const aliases = profile.nativeAliases ?? [];
    if (aliases.includes('$') || profile.skill.sigil === '$') {
      for (const match of text.matchAll(DOLLAR_TOKEN)) {
        const name = match[2] ?? '';
        const offset = (match.index ?? 0) + (match[1] ?? '').length;
        addSkill(name, offset, offset + 1 + name.length, profile.skill.fidelity === 'native-item');
      }
    }

    // File references are read for display and validation; the runtime decides
    // whether it injects content (Claude Code) or only receives the path. The
    // grammar is shared with the composer, so both sides agree on where a path
    // ends beside punctuation.
    if (profile.file.reference === 'at-path') {
      for (const segment of fileMentionSegments(text)) {
        if (segment.kind !== 'reference') continue;
        tokens.push({ part: { kind: 'file', path: segment.path, start: segment.start, end: segment.end } });
      }
    }
  }

  tokens.sort((a, b) => a.part.start - b.part.start || a.part.end - b.part.end);

  // A runtime that resolves only the first skill keeps the rest as text; the
  // declaration, not a backend name, decides how many parts survive.
  let keptSkills = 0;
  const consumed = tokens.filter((token) => {
    if (token.part.kind !== 'skill') return true;
    if (profile.skill.multiple === 'none') return false;
    if (profile.skill.multiple === 'first' && keptSkills >= 1) return false;
    keptSkills += 1;
    return true;
  });

  // Native items replace the sigil in the text, so the runtime does not also
  // resolve the same name from the words. Keep every other byte as typed.
  const removals = consumed
    .filter((token) => token.consumesText)
    .map((token) => ({ start: token.part.start, end: token.part.end }))
    .sort((a, b) => a.start - b.start);

  let loweredText = text;
  if (removals.length > 0) {
    let out = '';
    let cursor = 0;
    for (const range of removals) {
      out += text.slice(cursor, range.start);
      cursor = range.end;
    }
    out += text.slice(cursor);
    loweredText = out.replace(/^[ \t]+/u, '').trimEnd();
  }

  const shift = (value: number): number => {
    let removed = 0;
    for (const range of removals) {
      if (range.end <= value) removed += range.end - range.start;
    }
    return Math.max(0, value - removed);
  };
  const parts = consumed.map((token) => ({
    ...token.part,
    start: shift(token.part.start),
    end: shift(token.part.end),
  }));

  const unsupported = unsupportedCommandFor(request.runtime.id as AgentBackend, text);
  return {
    text: loweredText,
    parts,
    ...(unsupported ? { unsupported: { code: unsupported.code, message: unsupported.error } } : {}),
  };
}

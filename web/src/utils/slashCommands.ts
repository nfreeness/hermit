import type { SkillRef, SlashCommandInfo } from '@hermit/protocol';

/**
 * Built-in CLI entries the composer should not offer.
 *
 * Hermit answers these with a direct control, or they only mean something
 * inside a terminal, so listing them would add a second, worse entry. User and
 * project skills never appear here — they are the reason the palette exists.
 * The SDK only flags `builtin`; it does not say why an entry is built in, so
 * this list is maintained by hand. Unknown built-ins stay visible on purpose:
 * a new CLI command shows up instead of silently disappearing.
 */
const HIDDEN_BUILTINS = new Set([
  // The GUI already has the control: new conversation, model/effort/fast
  // switches, context ring, usage page, rename, autocompact setting, settings,
  // extensions, subagent and session lists. `/goal` stays in the palette: it is
  // how a goal is written, and hiding it makes a typed `/goal …` read like
  // ordinary text.
  'clear',
  'model',
  'effort',
  'fast',
  'context',
  'usage',
  'rename',
  'autocompact',
  'config',
  'mcp',
  'reload-plugins',
  'reload-skills',
  'agents',
  'list-agents',
  // Terminal-only or internal: prompt styling, CLI debug/health output,
  // design-integration handshakes, and workflow plumbing the client never
  // sends by hand.
  'color',
  'focus',
  'output-style',
  'debug',
  'doctor',
  'heapdump',
  'recap',
  'team-onboarding',
  'auto-mode-setup',
  'design',
  'design-consent',
  'design-revoke',
  'design-sync',
  '__remote-workflow',
  'workflow-launch-exec',
]);

/** The `/` palette's candidates: every skill, plus the built-ins the GUI keeps. */
export function visibleSlashCommands(commands: readonly SlashCommandInfo[]): SlashCommandInfo[] {
  return commands.filter(
    (command) => command.source !== 'builtin' || !HIDDEN_BUILTINS.has(command.name.replace(/^\/+/, '')),
  );
}

/**
 * One palette row. Commands and skills are separate sources on the wire; the
 * palette is where they meet, and a skill already reported as a command is not
 * repeated.
 */
export interface SlashEntry {
  kind: 'command' | 'skill';
  name: string;
  aliases?: string[];
  description?: string;
  argumentHint?: string;
  source?: string;
}

export function slashEntries(commands: readonly SlashCommandInfo[], skills: readonly SkillRef[]): SlashEntry[] {
  return entriesFrom(visibleSlashCommands(commands), skills);
}

/**
 * Every command the runtime reported plus its invocable skills, hidden
 * built-ins included. A sent prompt or a draft may name a command the palette
 * deliberately does not offer (the GUI owns `/clear`, `/model`, …), and that
 * text still came from the runtime's own catalog; rendering it as a token is
 * what keeps a command from reading like prose.
 */
export function commandCatalog(commands: readonly SlashCommandInfo[], skills: readonly SkillRef[]): SlashEntry[] {
  return entriesFrom(commands, skills);
}

function entriesFrom(commands: readonly SlashCommandInfo[], skills: readonly SkillRef[]): SlashEntry[] {
  const entries: SlashEntry[] = commands.map((command) => ({
    kind: 'command',
    name: command.name,
    ...(command.aliases ? { aliases: command.aliases } : {}),
    ...(command.description ? { description: command.description } : {}),
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    ...(command.source ? { source: command.source } : {}),
  }));
  const seen = new Set(entries.map((entry) => entry.name.replace(/^\/+/, '')));
  for (const skill of skills) {
    if (skill.enabled === false || skill.userInvocable === false) continue;
    const name = skill.name.replace(/^\/+/, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      kind: 'skill',
      name,
      ...(skill.description ? { description: skill.description } : {}),
    });
  }
  return entries;
}

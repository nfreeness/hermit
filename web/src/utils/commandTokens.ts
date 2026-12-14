/**
 * The command a prompt actually runs, read from its text.
 *
 * Hermit sends commands as the runtime's own `/name` text; only the leading
 * one is a command (the rest of the line is its argument). A name is a command
 * only when the runtime's catalog lists it — an unknown `/foo` is prose and
 * must not gain command styling.
 */

import type { SlashEntry } from './slashCommands';

export interface LeadingCommand {
  /** Wire text as written, e.g. `/goal`. */
  token: string;
  /** Name without the slash, as the runtime resolves it. */
  name: string;
  /** Index of the `/` in the prompt. */
  start: number;
  /** Index just past the name; the argument starts here. */
  end: number;
  description?: string;
}

/**
 * Read the leading command of a prompt.
 *
 * The shape matches the server's own command detection (`^\s*\/name`), so the
 * text that renders as a command is the text the runtime will run. Leading
 * whitespace stays outside the token.
 */
export function leadingCommand(text: string, entries: readonly SlashEntry[]): LeadingCommand | null {
  const match = /^\s*\/([A-Za-z0-9][A-Za-z0-9:_-]*)(?=\s|$)/u.exec(text);
  if (!match) return null;
  const name = match[1] ?? '';
  const entry = commandEntry(name, entries);
  if (!entry) return null;
  const start = match[0].lastIndexOf('/');
  return {
    token: `/${name}`,
    name,
    start,
    end: start + 1 + name.length,
    ...(entry.description ? { description: entry.description } : {}),
  };
}

/** The catalog entry a typed name or alias resolves to. */
export function commandEntry(name: string, entries: readonly SlashEntry[]): SlashEntry | null {
  const clean = name.replace(/^\/+/, '');
  for (const entry of entries) {
    if (entry.name.replace(/^\/+/, '') === clean) return entry;
    if (entry.aliases?.some((alias) => alias.replace(/^\/+/, '') === clean)) return entry;
  }
  return null;
}

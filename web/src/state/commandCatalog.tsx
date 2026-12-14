/**
 * The runtime's command catalog, for reading a sent prompt's leading command.
 *
 * The transcript renders the same token the composer shows; without the
 * catalog it would have to guess from the text, and an unknown `/foo` would
 * read as a command. A message rendered outside the workbench (the static
 * export) simply gets the empty default and keeps its plain text.
 */

import { createContext, useContext, type ReactNode } from 'react';
import type { SlashEntry } from '../utils/slashCommands';

const CommandCatalogContext = createContext<readonly SlashEntry[]>([]);

export function CommandCatalogProvider({ entries, children }: { entries: readonly SlashEntry[]; children: ReactNode }) {
  return <CommandCatalogContext.Provider value={entries}>{children}</CommandCatalogContext.Provider>;
}

export function useCommandCatalog(): readonly SlashEntry[] {
  return useContext(CommandCatalogContext);
}

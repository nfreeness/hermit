import type { FitAddon } from '@xterm/addon-fit';
import type { ITheme, Terminal } from '@xterm/xterm';

/**
 * The engine owns the shell connection and keeps writing to a terminal even
 * while its surface is closed, so it needs the pool. It must not import
 * `xtermPool` itself: that module pulls in xterm (~80 KB gzipped) and the
 * engine is part of the app shell, which would put the terminal library back
 * on the first paint. These operations only call members of an entry that a
 * view already created, so the types below are the whole dependency.
 */
export interface PooledTerminal {
  term: Terminal;
  fit: FitAddon;
  opened: boolean;
}

const pool = new Map<string, PooledTerminal>();

export function poolTerminal(terminalId: string, entry: PooledTerminal): void {
  pool.set(terminalId, entry);
}

export function poolEntry(terminalId: string): PooledTerminal | null {
  return pool.get(terminalId) ?? null;
}

export function markOpened(terminalId: string): PooledTerminal | null {
  const entry = pool.get(terminalId);
  if (!entry) return null;
  entry.opened = true;
  return entry;
}

export function writeTerminal(terminalId: string, data: string): void {
  const entry = pool.get(terminalId);
  if (entry) entry.term.write(data);
}

export function setTerminalTheme(terminalId: string, theme: ITheme): void {
  const entry = pool.get(terminalId);
  if (entry) entry.term.options.theme = theme;
}

/** Follow the appearance setting; xterm re-measures cells when this changes. */
export function setTerminalFont(terminalId: string, fontSize: number): void {
  const entry = pool.get(terminalId);
  if (entry && entry.term.options.fontSize !== fontSize) {
    entry.term.options.fontSize = fontSize;
  }
}

export function focusTerminal(terminalId: string): void {
  pool.get(terminalId)?.term.focus();
}

/**
 * Drop the local view before a replayed ring buffer is written. The server
 * buffer is cumulative, so appending it to an already-populated xterm would
 * duplicate scrollback after every reconnect.
 */
export function resetTerminal(terminalId: string): void {
  pool.get(terminalId)?.term.reset();
}

export function fitTerminal(terminalId: string): { cols: number; rows: number } | null {
  const entry = pool.get(terminalId);
  if (!entry || !entry.opened) return null;
  // Inactive tabs and the collapsed panel keep the host at zero size.
  // FitAddon clamps to one row/column there, which would resize the live PTY
  // and make the program redraw into it.
  if (!entry.term.element || entry.term.element.clientHeight === 0 || entry.term.element.clientWidth === 0) {
    return null;
  }
  try {
    entry.fit.fit();
  } catch {
    /* container may be hidden */
  }
  return { cols: entry.term.cols, rows: entry.term.rows };
}

export function disposeTerminal(terminalId: string): void {
  const entry = pool.get(terminalId);
  if (!entry) return;
  pool.delete(terminalId);
  try {
    entry.term.dispose();
  } catch {
    /* ignore */
  }
}

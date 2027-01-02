import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { poolEntry, poolTerminal, type PooledTerminal } from './xtermPoolCore';

export {
  disposeTerminal,
  fitTerminal,
  focusTerminal,
  markOpened,
  setTerminalFont,
  setTerminalTheme,
} from './xtermPoolCore';

const FALLBACK_FONT_FAMILY = "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace";

/**
 * The terminal renders with the app's code font, the same one markdown code
 * blocks use. Read it from the cascade instead of hardcoding a second stack;
 * `--app-font-code-default` is a literal value (not a `var()` reference), so
 * it survives `getPropertyValue`.
 */
function codeFontFamily(): string {
  if (typeof window === 'undefined') return FALLBACK_FONT_FAMILY;
  const value = getComputedStyle(document.documentElement).getPropertyValue('--app-font-code-default').trim();
  return value || FALLBACK_FONT_FAMILY;
}

export function getTerminal(terminalId: string, fontSize = 12): PooledTerminal {
  const existing = poolEntry(terminalId);
  if (existing) return existing;
  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: 'bar',
    fontFamily: codeFontFamily(),
    fontSize,
    lineHeight: 1.25,
    scrollback: 5000,
    allowProposedApi: true,
    // Prompt themes paint powerline segments with an explicit background and
    // ANSI `black` as the ink; theme-derived ANSI black can be a mid grey or
    // nearly the terminal background, which drops below readable contrast on a
    // coloured segment. xterm resolves this against the cell's own background,
    // so the ink is adjusted instead of repainting the palette (which would
    // change what programs mean by black). 4.5 is WCAG AA.
    minimumContrastRatio: 4.5,
    theme: undefined,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      window.open(uri, '_blank', 'noopener,noreferrer');
    }),
  );
  const entry = { term, fit, opened: false };
  poolTerminal(terminalId, entry);
  return entry;
}

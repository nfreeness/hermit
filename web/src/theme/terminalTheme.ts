import type { ITheme } from '@xterm/xterm';
import type { ResolvedTheme } from './appearance';

/**
 * ANSI colours live in the base token JSON (`term-ansi-*`), one set per mode
 * only: the palette describes what terminal programs mean by colour, so
 * switching the UI family must not repaint `git status`. `term-bg` / `term-fg`
 * / `term-cursor` still follow the family because they are the pane's surface
 * and ink. The constants below are only the fallback used before the
 * stylesheet is applied (first paint, SSR-less boot) — never the source of
 * truth for an active theme.
 */
const FALLBACK_ANSI: Record<ResolvedTheme, Record<string, string>> = {
  light: {
    black: '#8d8e8f',
    red: '#e02e2a',
    green: '#00a240',
    yellow: '#ffc300',
    blue: '#339cff',
    magenta: '#924ff7',
    cyan: '#339cff',
    white: '#1a1c1f',
    brightBlack: '#5f6062',
    brightRed: '#e02e2a',
    brightGreen: '#00a240',
    brightYellow: '#ffc300',
    brightBlue: '#339cff',
    brightMagenta: '#924ff7',
    brightCyan: '#339cff',
    brightWhite: '#1a1c1f',
  },
  dark: {
    black: '#8c8c8c',
    red: '#ff6764',
    green: '#40c977',
    yellow: '#ffd240',
    blue: '#339cff',
    magenta: '#ad7bf9',
    cyan: '#339cff',
    white: '#dfdfdf',
    brightBlack: '#a2a2a2',
    brightRed: '#ff6764',
    brightGreen: '#40c977',
    brightYellow: '#ffd240',
    brightBlue: '#339cff',
    brightMagenta: '#ad7bf9',
    brightCyan: '#339cff',
    brightWhite: '#dfdfdf',
  },
};

/** token suffix → ITheme key */
const ANSI_KEYS: [string, keyof ITheme][] = [
  ['black', 'black'],
  ['red', 'red'],
  ['green', 'green'],
  ['yellow', 'yellow'],
  ['blue', 'blue'],
  ['magenta', 'magenta'],
  ['cyan', 'cyan'],
  ['white', 'white'],
  ['bright-black', 'brightBlack'],
  ['bright-red', 'brightRed'],
  ['bright-green', 'brightGreen'],
  ['bright-yellow', 'brightYellow'],
  ['bright-blue', 'brightBlue'],
  ['bright-magenta', 'brightMagenta'],
  ['bright-cyan', 'brightCyan'],
  ['bright-white', 'brightWhite'],
];

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function terminalTheme(resolved: ResolvedTheme): ITheme {
  const fallback = FALLBACK_ANSI[resolved];
  const theme = {
    background: cssVar('--term-bg', resolved === 'dark' ? '#101214' : '#ffffff'),
    foreground: cssVar('--term-fg', resolved === 'dark' ? '#e8e6e0' : '#22221f'),
    cursor: cssVar('--term-cursor', resolved === 'dark' ? '#eeeeee' : '#3c3f43'),
    cursorAccent: cssVar('--term-bg', resolved === 'dark' ? '#101214' : '#ffffff'),
    selectionBackground: resolved === 'dark' ? 'rgba(238, 238, 238, 0.22)' : 'rgba(60, 63, 67, 0.2)',
  } as ITheme;
  for (const [suffix, key] of ANSI_KEYS) {
    // `key` is a colour-valued field on ITheme; the cast keeps the assignment
    // out of the `cursorStyle`/`fontFamily` string fields.
    (theme as Record<string, string>)[key] = cssVar(`--term-ansi-${suffix}`, fallback[key as string]);
  }
  return theme;
}

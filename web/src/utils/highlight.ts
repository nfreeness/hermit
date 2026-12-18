import type { createLowlight } from 'lowlight';
import { HIGHLIGHT_CHARS, HIGHLIGHT_ENTRIES, HIGHLIGHT_MAX_CHARS } from '../state/memoryBudget';
import { WeightedCache } from './weightedCache';

/** The lowlight instance type, taken from its factory so no separate type import is needed. */
type Highlighter = ReturnType<typeof createLowlight>;

/**
 * The transcript's syntax highlighting for non-Markdown code (tool results and
 * diffs). It is the same highlight.js grammar set and the same `--syntax-*`
 * theme the Markdown renderer uses, so a file read here colors like the same
 * code in a reply.
 *
 * The engine loads on first use, like the Markdown renderer's: most sessions
 * never open a file row, and they should not pay for the grammars.
 */
let engine: Promise<Highlighter | null> | null = null;
let highlighter: Highlighter | null = null;

function loadEngine(): Promise<Highlighter | null> {
  engine ??= import('lowlight')
    .then((module) => {
      highlighter = module.createLowlight(module.common);
      return highlighter;
    })
    .catch(() => null);
  return engine;
}

/** Resolve once the highlighter is available; the exporter awaits this. */
export function ensureCodeHighlight(): Promise<void> {
  return loadEngine().then(() => undefined);
}

/** One styled run of text inside a line. */
export interface CodeToken {
  text: string;
  /** highlight.js class names, or null for unstyled text. */
  className: string | null;
}

interface HastNode {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  mdx: 'markdown',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  pl: 'perl',
  lua: 'lua',
  r: 'r',
  sql: 'sql',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  graphql: 'graphql',
  gql: 'graphql',
  diff: 'diff',
  patch: 'diff',
  mk: 'makefile',
};

/**
 * The highlight.js grammar a file path implies. The name is a hint, not a
 * promise: a grammar the engine does not carry renders as plain text.
 * @param path - the file path the tool named.
 * @returns the grammar id, or null when the extension is unknown.
 */
export function languageFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  const name = parts[parts.length - 1] ?? '';
  if (/^(makefile|gnumakefile)$/i.test(name)) return 'makefile';
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return LANGUAGE_BY_EXTENSION[extension] ?? null;
}

function collect(node: HastNode, classes: string[], lines: CodeToken[][]): void {
  if (node.type === 'text') {
    const parts = (node.value ?? '').split('\n');
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) {
        lines[lines.length - 1].push({ text: part, className: classes.length > 0 ? classes.join(' ') : null });
      }
    });
    return;
  }
  const own = Array.isArray(node.properties?.className)
    ? node.properties.className.filter((name): name is string => typeof name === 'string' && name !== 'hljs')
    : [];
  const next = own.length > 0 ? [...classes, ...own] : classes;
  for (const child of node.children ?? []) collect(child, next, lines);
}

function compute(instance: Highlighter, text: string, lang: string): CodeToken[][] | null {
  if (!instance.registered(lang)) return null;
  try {
    const lines: CodeToken[][] = [[]];
    collect(instance.highlight(lang, text) as unknown as HastNode, [], lines);
    return lines;
  } catch {
    return null;
  }
}

/**
 * Recent results, so a re-render or an export does not re-tokenize the file.
 * A token tree weighs more than its source, so the cache is bounded by the
 * characters it holds, not only by how many files fit; one huge diff is not
 * worth pinning a whole generation of smaller results out of the cache.
 */
const cache = new WeightedCache<CodeToken[][] | null>({
  entries: HIGHLIGHT_ENTRIES,
  weight: HIGHLIGHT_CHARS,
});

function cacheKey(text: string, lang: string): string {
  return `${lang}\u0000${text}`;
}

function cached(text: string, lang: string): { hit: true; tokens: CodeToken[][] | null } | { hit: false } {
  const value = cache.get(cacheKey(text, lang));
  if (value === undefined) return { hit: false };
  return { hit: true, tokens: value };
}

function remember(text: string, lang: string, tokens: CodeToken[][] | null): CodeToken[][] | null {
  if (text.length > HIGHLIGHT_MAX_CHARS) return tokens;
  cache.set(cacheKey(text, lang), tokens, text.length);
  return tokens;
}

/** Cache counters for tests and diagnostics; hit/miss are cumulative. */
export function highlightCacheStats() {
  return cache.stats();
}

/** Drop cached highlight results (locale/theme switches in tests). */
export function clearHighlightCache(): void {
  cache.clear();
}

/**
 * The synchronous read used by a render that must finish now (a static export).
 * Returns null until the grammars have loaded; callers then get colors from
 * {@link highlightCodeLines} on a later pass.
 * @param text - the code to highlight.
 * @param lang - a grammar id from {@link languageFromPath}.
 * @returns one token list per line, or null when unavailable.
 */
export function highlightCodeLinesSync(text: string, lang: string | null): CodeToken[][] | null {
  if (!lang || !highlighter) return null;
  const hit = cached(text, lang);
  if (hit.hit) return hit.tokens;
  return remember(text, lang, compute(highlighter, text, lang));
}

/**
 * Highlight code and split it back into one token list per line, so a folded
 * body can slice lines instead of HTML. Grammar state spans lines (a block
 * comment keeps its class on every line it covers).
 * @param text - the code to highlight.
 * @param lang - a grammar id from {@link languageFromPath}.
 * @returns one token list per line, or null when the language is unknown.
 */
export async function highlightCodeLines(text: string, lang: string | null): Promise<CodeToken[][] | null> {
  if (!lang) return null;
  const instance = await loadEngine();
  if (!instance) return null;
  const hit = cached(text, lang);
  if (hit.hit) return hit.tokens;
  return remember(text, lang, compute(instance, text, lang));
}

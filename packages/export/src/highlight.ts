import { createLowlight, common } from 'lowlight';

type Highlighter = ReturnType<typeof createLowlight>;

const highlighter: Highlighter = createLowlight(common);

/** One styled run of text inside a line. */
export interface CodeToken {
  text: string;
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

/** The highlight.js grammar a file path implies. */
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

const MAX_CHARS = 256_000;
const cache = new Map<string, CodeToken[][] | null>();

/**
 * Highlight code and split it back into one token list per line. The grammar
 * set is loaded synchronously: static HTML export runs no effects, so its
 * first pass is already colored.
 */
export function highlightCodeLinesSync(text: string, lang: string | null): CodeToken[][] | null {
  if (!lang || !highlighter.registered(lang)) return null;
  const key = `${lang}\u0000${text}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let tokens: CodeToken[][] | null = null;
  try {
    const lines: CodeToken[][] = [[]];
    collect(highlighter.highlight(lang, text) as unknown as HastNode, [], lines);
    tokens = lines;
  } catch {
    tokens = null;
  }
  if (text.length <= MAX_CHARS) {
    if (cache.size >= 40) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, tokens);
  }
  return tokens;
}

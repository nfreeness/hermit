/**
 * Local file references in prose.
 *
 * Claude Code writes file references three ways: an explicit markdown link
 * (`[config.ts:311](server/src/config.ts:311)`), inline code
 * (`` `config.ts:311` ``), and a bare path in the sentence (`见 src/App.tsx`).
 * The renderer turns all three into the same anchor so one click handler opens
 * them; this module owns the lexical half only. Resolution and the containment
 * check happen on click, in the server.
 */

/** Parsed local destination: a relative or absolute path plus an optional line. */
export type FileLink = { path: string; line?: number };

/**
 * A markdown destination that names a local file. `file://` is decoded; a real
 * URL scheme (http:, mailto:, …) is not a file. A Windows drive letter is a
 * path, not a scheme.
 */
export function parseFileLink(href: string | undefined): FileLink | null {
  if (!href) return null;
  let value = href.trim();
  if (!value) return null;
  // Markdown percent-encodes destinations (a backslash becomes `%5C`); decode
  // before recognizing a scheme or drive letter. A stray `%` stays literal.
  if (value.includes('%')) {
    try {
      value = decodeURIComponent(value);
    } catch {
      /* not valid percent-encoding */
    }
  }
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
  } else if (/^[a-z][a-z0-9+.-]*:(?![0-9])/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
    // http:, https:, mailto: …; a Windows drive letter is a path, not a scheme.
    // A colon followed by digits is a line suffix (`App.tsx:311`), not a scheme.
    return null;
  } else if (value.startsWith('//') || value.startsWith('#')) {
    return null;
  }
  // `localhost:3000/app.js` is a host and port, not a file with a line suffix.
  if (/^[^/\\:]+:\d+[/\\]/.test(value)) return null;
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?)$/.exec(value);
  const path = (match ? match[1]! : value).trim();
  if (!path) return null;
  // `~/` names the home directory; the server resolves it and applies the
  // blocked-root policy. A bare `~` names no file.
  if (path === '~') return null;
  // A bare word is prose, not a path. A relative file always has a separator
  // or an extension; this keeps `[note](note)` out of the workbench.
  if (!/[\\/]/.test(path) && !/\.[a-z0-9]+$/i.test(path)) return null;
  const line = match ? Number(match[2]) : undefined;
  return line && Number.isFinite(line) ? { path, line } : { path };
}

/**
 * Extensions accepted for an inline-code token with no path separator
 * (`README.md`, `package.json`). Without a whitelist, `example.com` and
 * `v1.2.3` read as files; inline code is an explicit formatting signal, so a
 * known extension is enough to trust a bare name.
 */
const KNOWN_FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'md',
  'mdx',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'vue',
  'svelte',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'swift',
  'rb',
  'php',
  'cs',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'm',
  'mm',
  'sh',
  'zsh',
  'bash',
  'fish',
  'toml',
  'yaml',
  'yml',
  'xml',
  'plist',
  'sql',
  'graphql',
  'proto',
  'txt',
  'log',
  'lock',
  'csv',
  'tsv',
  'env',
  'gitignore',
  'dockerfile',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'pdf',
  'zip',
  'tar',
  'gz',
]);

/**
 * A path written as inline code: `server/src/config.ts:311`. Only one line and
 * no whitespace is accepted. The final segment must carry a known file
 * extension: inline code often names a directory (`src/components`,
 * `~/.hermit-ai`), and a directory is not something the preview can open.
 * Explicit markdown links can still point at a directory.
 */
export function inlineCodeFilePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || /\s/.test(trimmed)) return null;
  // A glob names a set of files, not one the server can open.
  if (/[*?[\]{}]/.test(trimmed)) return null;
  const parsed = parseFileLink(trimmed);
  if (!parsed) return null;
  const ext = /\.([A-Za-z][A-Za-z0-9]*)$/.exec(parsed.path)?.[1]?.toLowerCase();
  return ext && KNOWN_FILE_EXTENSIONS.has(ext) ? trimmed : null;
}

/**
 * A bare path in prose. It must contain a separator and end in an extension,
 * which keeps words and ratios (`and/or`) out. The lookbehind rejects a token
 * that continues another word, path, URL scheme or colon suffix, so
 * `https://host/a.ts` never lights up. CJK is a boundary, not a path
 * character: `见src/App.tsx` lights up, while a path through a Chinese
 * directory name does not. `~/` (and Windows' `~\`) is the one prefix that
 * names a directory without repeating it in the token.
 */
const BARE_PATH =
  /(?<![\w./\\@+:-~])(?:(?:\.{1,2}\/|~[\\/]|[A-Za-z]:[\\/]|\/)(?:[A-Za-z0-9._@+-]+[\\/])*[A-Za-z0-9._@+-]*\.[A-Za-z][A-Za-z0-9]*|(?:[A-Za-z0-9._@+-]+[\\/])+[A-Za-z0-9._@+-]*\.[A-Za-z][A-Za-z0-9]*)(?::\d+(?:-\d+)?)?/g;

/** The subset of mdast this module touches. */
export type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
};

function fileLinkNode(value: string, className: string[]): MdNode {
  return {
    type: 'link',
    url: value,
    children: [{ type: 'text', value }],
    data: { hProperties: { className } },
  };
}

/** Split one text run into plain text and file-link nodes. */
export function splitBarePaths(value: string): MdNode[] {
  const nodes: MdNode[] = [];
  let last = 0;
  BARE_PATH.lastIndex = 0;
  for (let match = BARE_PATH.exec(value); match; match = BARE_PATH.exec(value)) {
    if (match.index > last) nodes.push({ type: 'text', value: value.slice(last, match.index) });
    nodes.push(fileLinkNode(match[0], ['md-file-link']));
    last = match.index + match[0].length;
  }
  if (nodes.length === 0) return [{ type: 'text', value }];
  if (last < value.length) nodes.push({ type: 'text', value: value.slice(last) });
  return nodes;
}

function transformFileLinks(node: MdNode): void {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    // Inline code is an explicit signal; fenced code is never touched.
    if (child.type === 'inlineCode' && child.value !== undefined) {
      const path = inlineCodeFilePath(child.value);
      if (path) {
        next.push(fileLinkNode(path, ['md-file-link', 'md-file-code']));
        continue;
      }
    }
    // Text inside a link is already a target; splitting it would nest links.
    if (child.type === 'text' && child.value !== undefined && node.type !== 'link' && node.type !== 'linkReference') {
      next.push(...splitBarePaths(child.value));
      continue;
    }
    if (child.type !== 'link' && child.type !== 'linkReference' && child.type !== 'code') {
      transformFileLinks(child);
    }
    next.push(child);
  }
  node.children = next;
}

/**
 * Turn local file references in prose into links so the shared `<a>` renderer
 * can open them. Recognizes inline code and bare paths; explicit
 * `[label](path)` links already reach that renderer on their own pass.
 */
export function remarkLocalFileLinks() {
  return (tree: unknown) => {
    transformFileLinks(tree as MdNode);
  };
}

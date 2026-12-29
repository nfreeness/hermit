/**
 * Local file references in prose.
 *
 * Claude Code writes file references three ways: an explicit markdown link
 * (`[config.ts:311](server/src/config.ts:311)`), inline code
 * (`` `config.ts:311` ``), and a bare path in the sentence (`见 src/App.tsx`).
 * The renderer turns all three into the same anchor so one click handler opens
 * them; this module owns the lexical half only. Resolution and the containment
 * check happen on click, in the server.
 *
 * Paths are not ASCII-only and may carry a position (`:12`, `:12:5`, `:12-20`,
 * `#L12C3`, `#L12-L15`). A path-shaped token still has to look like one file:
 * bare words, routes (`/api/users.json`), host:port pairs, versions and globs
 * stay prose.
 */

/** Parsed local destination: a relative or absolute path plus an optional line. */
type FileLink = { path: string; line?: number };

/**
 * Trailing position suffix: `:line`, `:line:col`, `:line-endLine`, `#Lline`,
 * `#LlineCcol`, or a `#L` range. The lazy path group lets the last suffix win,
 * so `a.tsx:10:5` splits into a path and line/column instead of a filename
 * containing a colon.
 */
const POSITION_SUFFIX = /^(.*?)(?::(\d+)(?::(\d+)|-(\d+))?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;

const TRAILING_PUNCTUATION = /[.,;:!?]+$/u;
const ELIDED_SEGMENT = /(?:^|[\\/])(?:\.{3,}|…)(?:[\\/]|$)/;
const DOTFILE_NAME = /^\.[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u;
const EXTENSION = /[^./\\]\.[A-Za-z0-9_-]+$/;
// A relative name ending in a version (`claude-3.5-sonnet`, `python3.12`) is
// not a file; the dot is part of the version, not an extension.
const VERSION_SUFFIX = /\d\.\d[^./\\]*$/;
const ROOT_ONLY = /^(?:~[\\/]?|\.{1,2}[\\/]?|\/|[A-Za-z]:[\\/]|\\\\)$/;
const NUMERIC_DOTTED = /^\d+(?:\.\d+)+$/;

// Names common enough to be files without an extension. Only considered when
// the token is used as a path or inline code, never as a bare prose word.
// A standalone inline-code name has no path separator to disambiguate it from
// a CSS class or symbol (`turns.durationMs`, `.notice`), so it needs a known
// file extension; paths with a separator accept any extension.
const STANDALONE_FILE_EXTENSIONS = new Set([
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

const EXTENSIONLESS_FILE_NAMES = new Set([
  'Makefile',
  'makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Justfile',
  'justfile',
  'Rakefile',
  'Gemfile',
  'Procfile',
  'Brewfile',
  'Caddyfile',
  'Vagrantfile',
  'Jenkinsfile',
  'Podfile',
  'Fastfile',
  'Appfile',
  'Pipfile',
  'Tiltfile',
  'Earthfile',
  'Snakefile',
  'Dangerfile',
  'Guardfile',
  'Capfile',
  'Cartfile',
  'Berksfile',
  'BUILD',
  'WORKSPACE',
  'LICENSE',
  'LICENCE',
  'COPYING',
  'NOTICE',
  'AUTHORS',
  'CONTRIBUTORS',
  'CHANGELOG',
  'README',
  'CODEOWNERS',
]);

// A `/...` path without a prefix is only a file when it starts in a known
// filesystem root; otherwise `/api/users.json` or `/session/<id>` would link.
const ABSOLUTE_FILE_ROOTS = [
  '/Users/',
  '/home/',
  '/tmp/',
  '/var/',
  '/private/',
  '/etc/',
  '/opt/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/lib/',
  '/lib64/',
  '/root/',
  '/mnt/',
  '/media/',
  '/srv/',
  '/dev/',
  '/proc/',
  '/sys/',
  '/run/',
  '/boot/',
  '/workspace/',
  '/workspaces/',
  '/Volumes/',
  '/Applications/',
  '/System/',
  '/Library/',
];

const GENERIC_HOSTNAME_TLDS = new Set([
  'com',
  'net',
  'org',
  'io',
  'dev',
  'app',
  'ai',
  'co',
  'edu',
  'gov',
  'mil',
  'info',
  'biz',
  'xyz',
  'me',
  'tv',
  'gg',
  'chat',
  'cloud',
  'site',
  'online',
  'tech',
  'store',
  'link',
]);

const COUNTRY_HOSTNAME_TLDS = new Set([
  'uk',
  'de',
  'fr',
  'nl',
  'se',
  'no',
  'fi',
  'dk',
  'pl',
  'ch',
  'at',
  'be',
  'es',
  'it',
  'pt',
  'eu',
  'us',
  'ca',
  'au',
  'nz',
  'jp',
  'kr',
  'cn',
  'br',
  'ru',
  'mx',
  'ie',
  'cz',
  'tr',
  'sg',
  'hk',
  // C++ sources end in `.cc`, so `allocator.cc:217` names a file.
  'cc',
]);

const SINGLE_LABEL_HOSTNAMES = new Set(['localhost']);

function splitPosition(value: string): FileLink {
  const match = POSITION_SUFFIX.exec(value);
  if (!match) return { path: value };
  const prefix = match[1] ?? '';
  const lineText = match[2] ?? match[5];
  const line = lineText ? Number(lineText) : 0;
  if (!prefix || !Number.isSafeInteger(line) || line <= 0) return { path: value };
  return { path: prefix, line };
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSeparators(value: string): string {
  return value.replaceAll('\\', '/');
}

function basenameOf(value: string): string {
  const normalized = normalizeSeparators(value);
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function hasExtension(value: string): boolean {
  return EXTENSION.test(value);
}

function hasFileNameShape(value: string): boolean {
  return hasExtension(value) || EXTENSIONLESS_FILE_NAMES.has(value);
}

/** Standalone inline code may name a dotfile (`.gitignore`, `.env`). */
function isStandaloneFileName(value: string): boolean {
  if (EXTENSIONLESS_FILE_NAMES.has(value)) return true;
  const ext = /\.([A-Za-z][A-Za-z0-9]*)$/.exec(value)?.[1]?.toLowerCase();
  return ext !== undefined && STANDALONE_FILE_EXTENSIONS.has(ext);
}

/** With a directory in front, a dotfile without an extension is ambiguous
 * with a hidden directory (`~/.hermit-ai`), so it stays plain text. */
function isPathFileName(value: string): boolean {
  return hasFileNameShape(value);
}

function looksLikeHostname(segment: string, hasPosition: boolean): boolean {
  if (segment.startsWith('.')) return false;
  const lowered = segment.toLowerCase();
  if (SINGLE_LABEL_HOSTNAMES.has(lowered)) return true;
  if (NUMERIC_DOTTED.test(segment)) return true;
  const labels = lowered.split('.');
  const lastLabel = labels.at(-1);
  if (labels.length < 2 || lastLabel === undefined) return false;
  if (GENERIC_HOSTNAME_TLDS.has(lastLabel)) return true;
  return !hasPosition && COUNTRY_HOSTNAME_TLDS.has(lastLabel);
}

function looksLikeHostWithPort(segment: string): boolean {
  const match = /^([^:]+):\d+$/.exec(segment);
  return match !== null && looksLikeHostname(match[1] ?? '', true);
}

function hasApprovedAbsoluteRoot(value: string): boolean {
  const normalized = normalizeSeparators(value);
  return ABSOLUTE_FILE_ROOTS.some((prefix) => normalized.startsWith(prefix));
}

const SPACED_ABSOLUTE_ROOT = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/;
const SPACED_PATH_BODY =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +(?!-+\p{L})[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?:[\\/]|$))+$/u;

/**
 * Inline code with spaces is a file only when it is absolute and every word
 * is a plain name: `/Users/me/Mobile Documents/a - b.md` is, while
 * `/usr/local/bin/node server.js` is a command. A space only in the last
 * segment reads as a command, so it must sit under a user root, and nothing
 * past a `bin`/`sbin` folder counts.
 */
function isSpacedAbsoluteFilePath(text: string): boolean {
  if (!/\s/.test(text)) return false;
  const withoutPosition = splitPosition(text).path;
  const root = SPACED_ABSOLUTE_ROOT.exec(withoutPosition)?.[0];
  if (root === undefined) return false;
  const body = withoutPosition.slice(root.length);
  if (!body || !SPACED_PATH_BODY.test(body)) return false;
  const firstSpace = body.indexOf(' ');
  const segments = body.split(/[\\/]/);
  const foldersBeforeSpace = body.slice(0, firstSpace).split(/[\\/]/).slice(0, -1);
  if (foldersBeforeSpace.some((folder) => folder === 'bin' || folder === 'sbin')) return false;
  const spaceInFolder = /[\\/]/.test(body.slice(firstSpace));
  if (root === '/' && !spaceInFolder && !/^(?:Users|home)[\\/]/.test(body)) return false;
  if (body.endsWith('/') || body.endsWith('\\')) return true;
  const basename = segments.at(-1) ?? '';
  return isPathFileName(basename);
}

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
  if (value.includes('%')) value = safeDecodeURIComponent(value);
  let fileUrl = false;
  if (value.startsWith('file://')) {
    fileUrl = true;
    value = value.slice('file://'.length);
    if (!value) return null;
  } else if (/^[a-z][a-z0-9+.-]*:(?![0-9])/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
    // http:, https:, mailto: …; a Windows drive letter is a path, not a scheme.
    // A colon followed by digits is a line suffix (`App.tsx:311`), not a scheme.
    return null;
  } else if (value.startsWith('//') || value.startsWith('#')) {
    return null;
  }
  // `localhost:3000/app.js` is a host and port, not a file with a line suffix.
  if (!fileUrl && /^[^/\\:]+:\d+[/\\]/.test(value)) return null;
  // `example.com:8080` is an endpoint, not a filename with a line number.
  if (!fileUrl) {
    const hostPort = /^([^/\\:]+):\d+$/.exec(value);
    if (hostPort && looksLikeHostname(hostPort[1] ?? '', true)) return null;
  }
  const { path, line } = splitPosition(value);
  if (!path) return null;
  // `~/` names the home directory; the server resolves it and applies the
  // blocked-root policy. A bare `~` names no file.
  if (path === '~') return null;
  if (/[?#]/.test(path)) return null;
  // A bare word is prose, not a path. A relative file always has a separator
  // or an extension; this keeps `[note](note)` out of the workbench.
  if (
    !/[\\/]/.test(path) &&
    !/\.[a-z0-9]+$/i.test(path) &&
    !DOTFILE_NAME.test(path) &&
    !EXTENSIONLESS_FILE_NAMES.has(path)
  ) {
    return null;
  }
  return line ? { path, line } : { path };
}

/**
 * Classifies an inline-code token: no whitespace unless it is an absolute path
 * with spaces, one file-shaped name, no glob, no directory, no host:port.
 */
function inlineCodeCandidate(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return null;
  if (trimmed.includes('`') || /[<>]/.test(trimmed)) return null;
  // A glob names a set of files, not one the server can open.
  if (/[*?[\]{}]/.test(trimmed)) return null;
  // Escaped currency (`~\$235/mo`), not a path.
  if (/^~?\\?\$\d/.test(trimmed)) return null;
  if (/\s/.test(trimmed) && !isSpacedAbsoluteFilePath(trimmed)) return null;
  const { path: withoutPosition, line } = splitPosition(trimmed);
  if (!withoutPosition) return null;
  // `$HOME/.zshrc` starts at a shell variable, which no link resolver expands.
  if (/^\$[A-Z_][A-Z0-9_]*[\\/]/.test(withoutPosition)) return null;
  if (/:\/\//.test(withoutPosition)) return null;
  if (/[#?]/.test(withoutPosition)) return null;
  if (ELIDED_SEGMENT.test(withoutPosition)) return null;
  if (ROOT_ONLY.test(withoutPosition)) return null;
  const normalized = normalizeSeparators(withoutPosition);
  if (normalized.endsWith('/')) return null;
  const hasSeparator = /[\\/]/.test(withoutPosition);
  const basename = basenameOf(withoutPosition);
  if (!basename) return null;

  if (!hasSeparator) {
    if (!isStandaloneFileName(basename)) return null;
    if (looksLikeHostname(basename, line !== undefined)) return null;
    if (VERSION_SUFFIX.test(basename)) return null;
    return trimmed;
  }

  const explicitRoot =
    /^(?:\.{1,2}[\\/]|~[\\/]|\/|[A-Za-z]:[\\/]|\\\\)/.test(withoutPosition) || isWindowsDrivePath(withoutPosition);
  // A `/...` path needs a known filesystem root so routes stay plain code.
  if (normalized.startsWith('/') && !hasApprovedAbsoluteRoot(normalized)) return null;
  if (!explicitRoot) {
    // Link destinations allow these in a name; in code they are `!dist/a.js`,
    // `a.ts,b.ts`, `make&&./run.sh`. Tested decoded, so `docs/My%20File.md`
    // still counts as a path.
    const decoded = safeDecodeURIComponent(withoutPosition);
    if (/[&',!#%]/.test(decoded)) return null;
    const firstSegment = normalized.split('/')[0] ?? normalized;
    if (looksLikeHostname(firstSegment, line !== undefined)) return null;
    if (looksLikeHostWithPort(firstSegment)) return null;
    if (VERSION_SUFFIX.test(basename)) return null;
  }
  if (!isPathFileName(basename)) return null;
  return trimmed;
}

export function inlineCodeFilePath(value: string): string | null {
  return inlineCodeCandidate(value);
}

/** The candidate characters of a bare path in prose. CJK/full-width
 * punctuation, quotes, angle brackets and whitespace end a token. */
const BARE_CANDIDATE = /(?<![\w./\\@+~:-])[^\s<>"'`“”‘’«»‹›–—　-〿︐-︟︰-﹏！-／：-＠［-｀｛-･]+/gu;

function barePathCandidate(token: string): string | null {
  if (!token) return null;
  const fileUrl = token.startsWith('file://');
  if (fileUrl) {
    if (!token.slice('file://'.length).startsWith('/')) return null;
  } else {
    if (/:\/\//.test(token)) return null;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:(?![0-9])/.test(token) && !/^[A-Za-z]:[\\/]/.test(token)) return null;
  }
  if (/[*?]/.test(token)) return null;
  const { path: withoutPosition } = splitPosition(token);
  if (!withoutPosition) return null;
  if (/[#]/.test(withoutPosition)) return null;
  if (ELIDED_SEGMENT.test(withoutPosition)) return null;
  if (ROOT_ONLY.test(withoutPosition)) return null;
  const normalized = normalizeSeparators(withoutPosition);
  if (normalized.endsWith('/')) return null;
  const hasSeparator = /[\\/]/.test(withoutPosition);
  const explicitRelative = /^(?:\.{1,2}[\\/]|~[\\/])/.test(withoutPosition);
  const isDrive = /^[A-Za-z]:[\\/]/.test(withoutPosition);
  const isUnixAbsolute = normalized.startsWith('/');
  if (!isUnixAbsolute && !isDrive && !explicitRelative && !hasSeparator) return null;
  // A bare `/...` path needs a known filesystem root so routes stay text.
  if (isUnixAbsolute && !fileUrl && !hasApprovedAbsoluteRoot(normalized)) return null;
  const basename = basenameOf(withoutPosition);
  if (!basename || !isPathFileName(basename)) return null;
  if (!isUnixAbsolute && !isDrive && !explicitRelative) {
    const firstSegment = normalized.split('/')[0] ?? normalized;
    if (looksLikeHostname(firstSegment, false)) return null;
    if (looksLikeHostWithPort(firstSegment)) return null;
    if (VERSION_SUFFIX.test(basename)) return null;
  }
  return token;
}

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

/** Trim prose punctuation and unmatched brackets around a bare-path token. */
function trimBareToken(raw: string): { value: string; offset: number } {
  let start = 0;
  let end = raw.length;
  while (start < end && /^[([{]/.test(raw.slice(start))) start += 1;
  while (end > start && TRAILING_PUNCTUATION.test(raw.slice(start, end))) end -= 1;
  while (end > start && /^[)\]}]+$/.test(raw.slice(end - 1, end))) end -= 1;
  return { value: raw.slice(start, end), offset: start };
}

/** Split one text run into plain text and file-link nodes. */
export function splitBarePaths(value: string): MdNode[] {
  const nodes: MdNode[] = [];
  let last = 0;
  BARE_CANDIDATE.lastIndex = 0;
  for (let match = BARE_CANDIDATE.exec(value); match; match = BARE_CANDIDATE.exec(value)) {
    // A CJK prefix written flush against a relative path (`见src/a.ts`) is
    // prose, not part of the path. A CJK directory name (`文档/说明.md`) keeps
    // its first segment because the next character is a separator.
    const trimmed = trimBareToken(match[0]);
    let token = trimmed.value;
    let tokenStart = match.index + trimmed.offset;
    const cjkPrefix = /^[^\x00-\x7F]+/.exec(token);
    if (cjkPrefix && /^[A-Za-z0-9_]/.test(token.slice(cjkPrefix[0].length)) && /[\\/]/.test(token)) {
      tokenStart += cjkPrefix[0].length;
      token = token.slice(cjkPrefix[0].length);
    }
    if (!barePathCandidate(token)) continue;
    if (tokenStart > last) nodes.push({ type: 'text', value: value.slice(last, tokenStart) });
    nodes.push(fileLinkNode(token, ['md-file-link']));
    last = tokenStart + token.length;
  }
  if (last < value.length) nodes.push({ type: 'text', value: value.slice(last) });
  if (nodes.length === 0) return [{ type: 'text', value }];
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

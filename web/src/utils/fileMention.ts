/**
 * The wire form of a file or folder mention and its rendering in prompt text.
 *
 * The composer writes the plain `@path` the CLI already understands — a path
 * with whitespace is quoted — so a sent user message can read the same text
 * back without a second protocol. A mention starts at a token boundary; an
 * `@` inside a word (`me@example.com`) stays prose, matching the mention panel.
 */

export type FileMentionKind = 'file' | 'dir';

export type FileMentionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'reference'; path: string; fileKind: FileMentionKind };

/** The wire text the CLI reads: a directory keeps its trailing slash. */
export function fileMentionToken(path: string, kind: FileMentionKind): string {
  const target = kind === 'dir' ? `${path}/` : path;
  return /\s/u.test(target) ? `@"${target}"` : `@${target}`;
}

/** The inline label: the name only, a directory with its trailing slash. */
export function fileMentionLabel(path: string, kind: FileMentionKind): string {
  const name = path.split('/').filter(Boolean).pop() ?? path;
  return kind === 'dir' ? `${name}/` : name;
}

/** A token boundary, then the quoted or bare wire form. */
const MENTION_PATTERN = /(^|[^\w.%+-])@(?:"([^"\n]+)"|([^\s@]+))/gu;

/**
 * Split prompt text into plain runs and file/folder mentions.
 *
 * Session references are not handled here: callers split those first, so the
 * `@[label](…)` form never reaches this parser. A malformed quoted path (no
 * closing quote) is left as text.
 */
export function fileMentionSegments(text: string): FileMentionSegment[] {
  const segments: FileMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const token = match[2] ?? match[3];
    // Another client's `@[label]`, or a quoted path with no closing quote, is
    // not a reference this app wrote.
    if (!token || token.startsWith('[') || token.startsWith('"')) continue;
    const start = (match.index ?? 0) + match[1].length;
    const kind: FileMentionKind = token.endsWith('/') ? 'dir' : 'file';
    const path = kind === 'dir' ? token.replace(/\/+$/u, '') : token;
    if (!path) continue;
    if (start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, start) });
    segments.push({ kind: 'reference', path, fileKind: kind });
    cursor = (match.index ?? 0) + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

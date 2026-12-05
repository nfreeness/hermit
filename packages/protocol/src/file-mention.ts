/**
 * The wire form of a file or folder mention.
 *
 * One spelling is shared by the composer, the server's input lowering and the
 * CLI-facing text: an `@path`, quoted when the bare grammar cannot read it
 * back verbatim. A harness declares the depth of its support in
 * `FileInputProfile`; the token itself does not change per runtime.
 */

export type FileMentionKind = 'file' | 'dir';

type FileMentionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'reference'; path: string; fileKind: FileMentionKind; start: number; end: number };

/**
 * Punctuation that ends a bare mention even without a following space. Only
 * full-width sentence marks qualify: Chinese prose puts them directly before
 * the next word, while they are effectively never part of a real path. ASCII
 * marks stay inside the token (`.` is an extension, `a,b.ts` can still be a
 * name) and are only removed when they end the token.
 */
const BARE_TERMINATOR = '，。；：！？、';

/** Punctuation that is not part of a path when it ends a bare token. */
const TRAILING_PUNCTUATION = new RegExp(`[.,;:!?${BARE_TERMINATOR})\\]）】」』]+$`, 'u');

/**
 * Characters the bare grammar cannot carry: whitespace ends the token, a
 * full-width mark ends it mid-way, and `@` belongs to the pattern itself. A
 * path containing one needs the quoted form.
 */
const NEEDS_QUOTES = new RegExp(`[\\s@${BARE_TERMINATOR}]`, 'u');

/** The wire text a reader sees: a directory keeps its trailing slash. */
export function formatFileMention(path: string, kind: FileMentionKind): string {
  const target = kind === 'dir' ? `${path}/` : path;
  // The quoted form has no escaping, so a path that itself contains a quote
  // cannot be quoted; the bare form is the only spelling left for it.
  if (target.includes('"')) return `@${target}`;
  const needsQuotes = NEEDS_QUOTES.test(target) || TRAILING_PUNCTUATION.test(target);
  return needsQuotes ? `@"${target}"` : `@${target}`;
}

/** The inline label: the name only, a directory with its trailing slash. */
export function fileMentionLabel(path: string, kind: FileMentionKind): string {
  const name = path.split('/').filter(Boolean).pop() ?? path;
  return kind === 'dir' ? `${name}/` : name;
}

/** A token boundary, then the quoted or bare wire form. */
const MENTION_PATTERN = new RegExp(`(^|[^\\w.%+-])@(?:"([^"\\n]+)"|([^\\s@${BARE_TERMINATOR}]+))`, 'gu');

/**
 * Split prompt text into plain runs and file/folder mentions.
 *
 * Session references are not handled here: callers split those first, so the
 * `@[label](…)` form never reaches this parser. A malformed quoted path (no
 * closing quote) is left as text. A bare token ends at whitespace or at a
 * full-width sentence mark, and trailing sentence punctuation is dropped — all
 * of it stays part of the surrounding text — while a quoted token keeps
 * everything between the quotes.
 */
export function fileMentionSegments(text: string): FileMentionSegment[] {
  const segments: FileMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const quoted = match[2] !== undefined;
    const bare = match[3];
    // A path containing `"` can only be spelled bare (the quoted form has no
    // escaping), so it also keeps its trailing punctuation as written.
    const token = quoted ? match[2] : bare?.includes('"') ? bare : bare?.replace(TRAILING_PUNCTUATION, '');
    // Another client's `@[label]`, or a quoted path with no closing quote, is
    // not a reference this app wrote.
    if (!token || token.startsWith('[') || token.startsWith('"')) continue;
    const start = (match.index ?? 0) + match[1].length;
    const kind: FileMentionKind = token.endsWith('/') ? 'dir' : 'file';
    const path = kind === 'dir' ? token.replace(/\/+$/u, '') : token;
    if (!path) continue;
    if (start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, start) });
    // End the reference where the path ends, not where the regex match does:
    // stripped punctuation belongs to the text that follows.
    const end = start + (quoted ? token.length + 3 : token.length + 1);
    segments.push({ kind: 'reference', path, fileKind: kind, start, end });
    cursor = end;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

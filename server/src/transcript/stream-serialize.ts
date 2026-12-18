/**
 * Incremental JSON serialization matching `JSON.stringify(value)` byte for
 * byte, yielding bounded chunks as they are produced so a full response never
 * exists as one string in the worker heap. Pass 1 feeds chunks to SHA-1 for
 * the ETag; pass 2 writes them to the socket (optionally through gzip).
 */

const CHUNK_CHARS = 32 * 1024;

function hex4(code: number): string {
  return code.toString(16).padStart(4, '0');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Escaped JSON string body for a chunk boundary without splitting pairs. */
function encodeStringPiece(text: string, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code < 0x20) out += `\\u${hex4(code)}`;
    else if (isHighSurrogate(code)) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (isLowSurrogate(next)) {
        out += text.slice(i, i + 2);
        i += 1;
      } else {
        out += `\\u${hex4(code)}`;
      }
    } else if (isLowSurrogate(code)) {
      out += `\\u${hex4(code)}`;
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/** Bounded pieces of one JSON string literal, never splitting a surrogate pair. */
function* stringPieces(value: string, pieceLimit: number): Generator<string> {
  yield '"';
  let start = 0;
  while (start < value.length) {
    let end = Math.min(value.length, start + pieceLimit);
    if (end < value.length && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) {
      if (end - 1 > start) end -= 1;
      else end += 1;
    }
    if (end === start) end = Math.min(value.length, start + 1);
    yield encodeStringPiece(value, start, end);
    start = end;
  }
  yield '"';
}

/**
 * Lazily walk `value` in JSON.stringify order, yielding bounded pieces. The
 * traversal only advances as the consumer pulls, so producing the first chunk
 * never touches the rest of a large response.
 */
function* valuePieces(value: unknown, pieceLimit: number): Generator<string> {
  if (value === null) {
    yield 'null';
    return;
  }
  switch (typeof value) {
    case 'string':
      yield* stringPieces(value, pieceLimit);
      return;
    case 'number':
      yield Number.isFinite(value) ? JSON.stringify(value) : 'null';
      return;
    case 'boolean':
      yield value ? 'true' : 'false';
      return;
    case 'object': {
      if (Array.isArray(value)) {
        yield '[';
        for (let i = 0; i < value.length; i += 1) {
          if (i > 0) yield ',';
          const entry = value[i];
          if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
            yield 'null';
          } else {
            yield* valuePieces(entry, pieceLimit);
          }
        }
        yield ']';
        return;
      }
      const record = value as Record<string, unknown>;
      yield '{';
      let first = true;
      for (const key of Object.keys(record)) {
        const entry = record[key];
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
        if (!first) yield ',';
        first = false;
        const keyJson = JSON.stringify(key) ?? '""';
        // Keys are short; chunking only matters for values.
        yield keyJson;
        yield ':';
        yield* valuePieces(entry, pieceLimit);
      }
      yield '}';
      return;
    }
    default:
      throw new TypeError(`unsupported JSON value: ${typeof value}`);
  }
}

/** Yield strings whose concatenation is byte-identical to JSON.stringify(value). */
export function* serializeJsonChunks(value: unknown, emitSize = CHUNK_CHARS): Generator<string> {
  const target = Math.max(1, Math.trunc(emitSize));
  const pieceLimit = Math.max(1, Math.min(CHUNK_CHARS, target));
  let pending = '';
  for (const piece of valuePieces(value, pieceLimit)) {
    if (!piece) continue;
    pending += piece;
    if (pending.length >= target) {
      yield pending;
      pending = '';
    }
  }
  if (pending.length > 0) yield pending;
}

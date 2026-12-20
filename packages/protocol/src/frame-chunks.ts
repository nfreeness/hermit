/**
 * Transport-level fragmentation for a single oversized server frame.
 *
 * A logical JSON payload larger than the `/ws` outbound hard limit is sliced
 * into bounded `frame_chunk` wire frames and reassembled verbatim before the
 * client parses it. This module is pure and shared by server tests, the hub
 * queue, and the web socket client; `frame_chunk` is not a `ServerMsg` and
 * never reaches message handlers.
 */
export const FRAME_CHUNKS_CAPABILITY = 'frame_chunks';

export interface FrameChunkMsg {
  type: 'frame_chunk';
  /** Short connection-local id shared by every chunk of one logical frame. */
  id: string;
  index: number;
  count: number;
  /** A slice of the original JSON text, cut by UTF-16 code units. */
  data: string;
}

/**
 * Safety ceiling for client reassembly only: above the maximum string length
 * a JavaScript engine can serialize, so every legal wire payload passes.
 */
export const MAX_FRAME_PAYLOAD_CHARS = 512 * 1024 * 1024;
/** Target wire bytes per chunk before other limits shrink it. */
export const FRAME_CHUNK_TARGET_BYTES = 256 * 1024;
/** Reserve for the JSON envelope around one escaped chunk. */
export const FRAME_CHUNK_ENVELOPE_BYTES = 512;
/** Below this chunk budget fragmentation is disabled and the legacy path applies. */
export const FRAME_CHUNK_MIN_BUDGET_BYTES = 2048;
export const FRAME_CHUNK_ID_MAX_CHARS = 64;

export interface FrameChunkAssembly {
  id: string | null;
  count: number;
  nextIndex: number;
  parts: string[];
  chars: number;
}

export function emptyFrameChunkAssembly(): FrameChunkAssembly {
  return { id: null, count: 0, nextIndex: 0, parts: [], chars: 0 };
}

export type FrameChunkErrorCode = 'frame_chunk_invalid' | 'frame_chunk_out_of_order' | 'frame_chunk_overflow';

export type FrameChunkApplyResult =
  | { ok: true; state: FrameChunkAssembly; payload?: string }
  | { ok: false; state: FrameChunkAssembly; code: FrameChunkErrorCode };

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function isFrameChunkMessage(value: unknown): value is FrameChunkMsg {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.type !== 'frame_chunk') return false;
  if (typeof record.id !== 'string' || record.id.length === 0) return false;
  if (record.id.length > FRAME_CHUNK_ID_MAX_CHARS) return false;
  if (!isSafeCount(record.count)) return false;
  if (typeof record.index !== 'number' || !Number.isSafeInteger(record.index)) return false;
  if (record.index < 0 || record.index >= record.count) return false;
  return typeof record.data === 'string';
}

function rejected(code: FrameChunkErrorCode): FrameChunkApplyResult {
  return { ok: false, state: emptyFrameChunkAssembly(), code };
}

/**
 * Apply one `frame_chunk` frame. Returns the completed JSON payload once the
 * last chunk arrives. Index 0 always starts a fresh assembly; any other
 * order, id or count mismatch discards the partial frame.
 */
export function applyFrameChunkFrame(state: FrameChunkAssembly, frame: FrameChunkMsg): FrameChunkApplyResult {
  if (!isFrameChunkMessage(frame)) return rejected('frame_chunk_invalid');
  if (frame.index === 0) {
    if (frame.data.length > MAX_FRAME_PAYLOAD_CHARS) return rejected('frame_chunk_overflow');
    if (frame.count === 1) {
      return { ok: true, state: emptyFrameChunkAssembly(), payload: frame.data };
    }
    return {
      ok: true,
      state: {
        id: frame.id,
        count: frame.count,
        nextIndex: 1,
        parts: [frame.data],
        chars: frame.data.length,
      },
    };
  }
  if (state.id === null || state.id !== frame.id || state.count !== frame.count || frame.index !== state.nextIndex) {
    return rejected('frame_chunk_out_of_order');
  }
  const chars = state.chars + frame.data.length;
  if (chars > MAX_FRAME_PAYLOAD_CHARS) return rejected('frame_chunk_overflow');
  const parts = [...state.parts, frame.data];
  if (frame.index === frame.count - 1) {
    return { ok: true, state: emptyFrameChunkAssembly(), payload: parts.join('') };
  }
  return {
    ok: true,
    state: {
      id: frame.id,
      count: frame.count,
      nextIndex: state.nextIndex + 1,
      parts,
      chars,
    },
  };
}

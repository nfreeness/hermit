/**
 * Stable renderer sampling shared by the ledger and renderer leak gates.
 *
 * A forced GC only proves an old published snapshot was unreachable if the GC
 * ran after the last structural publish and no publish happened before the
 * sample. `collectStableRenderSample` therefore alternates GC and a single
 * synchronous `status()` + `sample()` read, and accepts a sample only after
 * two consecutive post-GC states match. If the page keeps publishing, it fails
 * closed instead of returning a misleading sample.
 */
export function sameRenderState(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (!Number.isFinite(a.generation) || !Number.isFinite(b.generation)) return false;
  if (a.generation !== b.generation) return false;
  const pa = a.published;
  const pb = b.published;
  if (!pa || !pb || typeof pa !== 'object' || typeof pb !== 'object') return false;
  if (![pa.context, pa.sessions, pa.detail].every((value) => Number.isFinite(value))) return false;
  return pa.context === pb.context && pa.sessions === pb.sessions && pa.detail === pb.detail;
}

export async function collectStableRenderSample({ collectGarbage, read, maxAttempts = 5, observerReady = true } = {}) {
  if (typeof collectGarbage !== 'function' || typeof read !== 'function') {
    throw new TypeError('collectStableRenderSample requires collectGarbage and read functions');
  }
  if (observerReady !== true) return null;
  const attemptsLimit = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 5;
  let previousStatus = null;
  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    await collectGarbage();
    const result = await read();
    const status = result?.status;
    if (!status || typeof status !== 'object' || !result || !('sample' in result)) {
      throw new Error('collectStableRenderSample read() must return { status, sample }');
    }
    if (previousStatus && sameRenderState(previousStatus, status)) {
      return result.sample;
    }
    previousStatus = status;
  }
  throw new Error(
    `render sample did not settle after ${attemptsLimit} GC attempts ` +
      `(generation=${previousStatus?.generation ?? 'unknown'}, ` +
      `published=${JSON.stringify(previousStatus?.published ?? null)})`,
  );
}

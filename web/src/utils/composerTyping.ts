/**
 * Whether the user typed in the composer moments ago, so streaming work can
 * step aside. One module-level window: each renderer has one composer, and
 * every reader only needs "recently" as a yes/no.
 *
 * The window is longer than a keystroke interval on purpose. A fast typist
 * never leaves a gap big enough for a streamed render to fit between keys, so
 * keeping the window open while the burst lasts is what makes typing win.
 */
export const COMPOSER_TYPING_IDLE_MS = 800;

let lastTypingAt = Number.NEGATIVE_INFINITY;

export function markComposerTyping(now = Date.now()): void {
  lastTypingAt = now;
}

/** Sending ends the typing burst: the next frame is the user's, not a key's. */
export function clearComposerTyping(): void {
  lastTypingAt = Number.NEGATIVE_INFINITY;
}

export function isComposerTypingRecently(now = Date.now()): boolean {
  return now - lastTypingAt < COMPOSER_TYPING_IDLE_MS;
}

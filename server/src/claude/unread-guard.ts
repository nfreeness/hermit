/**
 * A short window after Hermit writes to a transcript itself.
 *
 * The project watcher cannot tell a metadata row from a new message: a rename
 * appends `custom-title`, and a stale terminal registry row can make that look
 * like an external writer. Suppressing the mark for a couple of seconds keeps
 * a rename from lighting up the sidebar; a real external turn still writes
 * after the window and is evaluated normally.
 */
const SUPPRESS_MS = 2_000;
const suppressed = new Map<string, number>();

export function suppressAutoUnread(sessionId: string): void {
  const now = Date.now();
  // Renames are rare, but a process that runs for weeks must not keep an
  // entry for every one of them.
  for (const [id, until] of suppressed) {
    if (now > until) suppressed.delete(id);
  }
  suppressed.set(sessionId, now + SUPPRESS_MS);
}

/**
 * Consume the suppression once. The window only has to cover the debounce and
 * the registry's view of Hermit's own write. A flush after it is treated as
 * external: correct for a real message, and harmless for a metadata row
 * because the external-turn tracker decides from the transcript, not a count.
 */
export function consumeUnreadSuppression(sessionId: string): boolean {
  const until = suppressed.get(sessionId);
  if (!until) return false;
  suppressed.delete(sessionId);
  return Date.now() <= until;
}

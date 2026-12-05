/**
 * Dragging a conversation row from the sidebar into the composer.
 *
 * The sidebar already drags rows to reorder them inside the list; that gesture
 * stays internal to the sidebar. The payload here is the transferable half: a
 * row writes it to `dataTransfer`, and the composer turns it into the same
 * session reference the `@` panel inserts. The reorder handlers never look at
 * this type, so dropping into the composer cannot move the row.
 */

import { MAX_SESSION_REFERENCES, parseSessionReferences } from '@hermit/protocol/session-reference';

/** A private type keeps a conversation drag distinct from files and text. */
export const SESSION_DRAG_MIME = 'application/x-hermit-session';

/** One conversation on its way from the sidebar to the composer. */
interface SessionDragPayload {
  sessionId: string;
  /** Title captured at drag start; the mention falls back to the id when empty. */
  label: string;
}

/** Write the conversation a row drag carries. */
export function writeSessionDrag(dataTransfer: DataTransfer, session: { id: string; title: string }): void {
  const payload: SessionDragPayload = { sessionId: session.id, label: session.title };
  dataTransfer.setData(SESSION_DRAG_MIME, JSON.stringify(payload));
}

/** Read the conversation a drag carries, or null for any other drag. */
export function readSessionDrag(dataTransfer: DataTransfer): SessionDragPayload | null {
  if (!dataTransfer.types.includes(SESSION_DRAG_MIME)) return null;
  const raw = dataTransfer.getData(SESSION_DRAG_MIME);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SessionDragPayload> | null;
    if (typeof value?.sessionId !== 'string' || value.sessionId === '') return null;
    return { sessionId: value.sessionId, label: typeof value.label === 'string' ? value.label : '' };
  } catch {
    return null;
  }
}

/** What dropping one conversation onto the current draft should do. */
type SessionDropDecision = 'insert' | 'self' | 'duplicate' | 'limit';

/**
 * Decide the drop before touching the editor.
 * @param text - the draft's current wire text.
 * @param sessionId - the conversation being dropped.
 * @param currentSessionId - the conversation being written, which cannot reference itself.
 * @returns whether the drop inserts, or why it does not.
 */
export function sessionDropDecision(
  text: string,
  sessionId: string,
  currentSessionId: string | null,
): SessionDropDecision {
  if (sessionId === currentSessionId) return 'self';
  const referenced = parseSessionReferences(text);
  if (referenced.some((reference) => reference.sessionId === sessionId)) return 'duplicate';
  if (referenced.length >= MAX_SESSION_REFERENCES) return 'limit';
  return 'insert';
}

/**
 * Session mentions in rendered prompt text.
 *
 * A sent message keeps the canonical `@[label](hermit-session:…)` form, so the
 * bubble shows the captured label and can open the conversation it names.
 */

import { MessageIcon } from '../Icons';
import { Tip } from './Tooltip';

/** Open the conversation behind a mention. */
export type SessionOpenHandler = (sessionId: string) => void;

/**
 * A captured label may already carry the `@` another client wrote; the icon
 * replaces that marker, so the title itself stays plain.
 */
export function sessionReferenceLabel(label: string): string {
  return label.replace(/^@\s*/u, '').trim() || label;
}

/**
 * The one visual form of a session mention: the same message icon the `@` panel
 * uses for its 会话 group, plus the captured title, coloured like a link. The
 * composer and a sent bubble share it so the reference does not change shape on
 * send.
 */
export function SessionReferenceBody({ label }: { label: string }) {
  return (
    <>
      <MessageIcon className="ref-icon" aria-hidden="true" />
      <span className="ref-label">{sessionReferenceLabel(label)}</span>
    </>
  );
}

/**
 * One session mention inside rendered text. Without an opener — the static
 * HTML export, for instance — the mention keeps its look but stays inert.
 */
export function SessionReferenceChip({
  label,
  sessionId,
  onOpen,
}: {
  label: string;
  sessionId?: string;
  onOpen?: SessionOpenHandler;
}) {
  const title = sessionReferenceLabel(label);
  if (!onOpen || !sessionId) {
    return (
      <Tip text={title} side="top" wide>
        <span className="ref message-session-ref" data-session-id={sessionId}>
          <SessionReferenceBody label={label} />
        </span>
      </Tip>
    );
  }
  return (
    <Tip text={title} side="top" wide>
      <button
        type="button"
        className="ref message-session-ref"
        data-session-id={sessionId}
        onClick={() => onOpen(sessionId)}
      >
        <SessionReferenceBody label={label} />
      </button>
    </Tip>
  );
}

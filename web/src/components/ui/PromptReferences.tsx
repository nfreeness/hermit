/**
 * Rendered prompt text, with both kinds of inline reference.
 *
 * Session references own the canonical `@[label](hermit-session:…)` form, so
 * they are split first; the plain runs between them are then split into file
 * and folder mentions. Keeping one pass order means a session label can never
 * be mistaken for a file path.
 */

import { Fragment } from 'react';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { fileMentionSegments } from '@hermit/protocol/file-mention';
import { FileReferenceChip } from './FileReference';
import { SessionReferenceChip, type SessionOpenHandler } from './SessionReference';

export function PromptReferenceText({ text, onOpen }: { text: string; onOpen?: SessionOpenHandler }) {
  const segments = sessionReferenceSegments(text);
  if (!segments.some((segment) => segment.kind === 'reference')) {
    return <FileReferenceText text={text} />;
  }
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'reference' ? (
          <SessionReferenceChip key={index} label={segment.label} sessionId={segment.sessionId} onOpen={onOpen} />
        ) : (
          <FileReferenceText key={index} text={segment.text} />
        ),
      )}
    </>
  );
}

/** One plain run of prompt text, with its file and folder mentions. */
function FileReferenceText({ text }: { text: string }) {
  const segments = fileMentionSegments(text);
  if (segments.length === 1 && segments[0].kind === 'text') return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'text' ? (
          <Fragment key={index}>{segment.text}</Fragment>
        ) : (
          <FileReferenceChip key={index} path={segment.path} kind={segment.fileKind} />
        ),
      )}
    </>
  );
}

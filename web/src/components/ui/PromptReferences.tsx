/**
 * Rendered prompt text, with its inline references and leading command.
 *
 * Session references own the canonical `@[label](hermit-session:…)` form, so
 * they are split first; the plain runs between them are then split into file
 * and folder mentions. Keeping one pass order means a session label can never
 * be mistaken for a file path. The leading command is split before both,
 * because it is only a command at the very start of the prompt and its name is
 * matched against the runtime's catalog.
 */

import { Fragment } from 'react';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { fileMentionSegments } from '@hermit/protocol/file-mention';
import { leadingCommand } from '../../utils/commandTokens';
import type { SlashEntry } from '../../utils/slashCommands';
import { CommandTokenBody } from './CommandReference';
import { FileReferenceChip } from './FileReference';
import { SessionReferenceChip, type SessionOpenHandler } from './SessionReference';

export function PromptReferenceText({
  text,
  onOpen,
  commands,
}: {
  text: string;
  onOpen?: SessionOpenHandler;
  /** The runtime's catalog; without it every `/name` stays plain text. */
  commands?: readonly SlashEntry[];
}) {
  const command = commands && commands.length > 0 ? leadingCommand(text, commands) : null;
  if (!command) return <ReferenceText text={text} onOpen={onOpen} />;
  return (
    <>
      {command.start > 0 && <ReferenceText text={text.slice(0, command.start)} onOpen={onOpen} />}
      <span className="ref message-command-ref">
        <CommandTokenBody token={command.token} description={command.description} />
      </span>
      <ReferenceText text={text.slice(command.end)} onOpen={onOpen} />
    </>
  );
}

/** One run of prompt text, with its session and file references. */
function ReferenceText({ text, onOpen }: { text: string; onOpen?: SessionOpenHandler }) {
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

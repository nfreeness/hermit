/**
 * A file or folder mention in rendered prompt text.
 *
 * A sent message keeps the plain `@path` the CLI reads, so the bubble swaps
 * the typed path for the same icon plus name the composer showed. Unlike a
 * session reference it has nowhere to navigate: the path is only worth
 * confirming, so the tooltip carries the full one.
 */

import { FileIcon, FolderIcon } from '../Icons';
import { fileMentionLabel, type FileMentionKind } from '@hermit/protocol/file-mention';
import { Tip } from './Tooltip';

export function FileReferenceChip({ path, kind }: { path: string; kind: FileMentionKind }) {
  const Icon = kind === 'dir' ? FolderIcon : FileIcon;
  return (
    <Tip text={path} side="top" wide>
      <span className="ref message-file-ref">
        <Icon className="ref-icon" aria-hidden="true" />
        <span className="ref-label">{fileMentionLabel(path, kind)}</span>
      </span>
    </Tip>
  );
}

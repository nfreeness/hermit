import type { ImageRef } from '@hermit/protocol';
import {
  appendAttachments,
  createAttachmentKey,
  MAX_IMAGES,
  reconcileAttachments,
  type AttachmentState,
} from './attachments';

/**
 * An ordinary send this connection wrote but has not seen confirmed yet.
 * Kept in memory only for the current connection: no persistence, no
 * cross-`hello` carry, and nothing on the wire.
 */
export interface InFlightSend {
  runId: string;
  /** Client-minted item id; matches the server's echoed `user_item.id`. */
  itemId: string;
  /** Target conversation; null for a new-chat draft. */
  sessionId: string | null;
  text: string;
  images: ImageRef[];
  sentAt: number;
}

export function recordInFlightSend(map: Map<string, InFlightSend>, record: InFlightSend): void {
  map.set(record.runId, record);
}

/**
 * Drop the record for `runId`. With `itemId`, only when the echoed item is
 * this send's own; a mismatched echo leaves the record for `run_status`.
 */
export function confirmInFlightSend(map: Map<string, InFlightSend>, runId: string, itemId?: string): boolean {
  const record = map.get(runId);
  if (!record) return false;
  if (itemId !== undefined && record.itemId !== itemId) return false;
  map.delete(runId);
  return true;
}

/** Take every record in send order and empty the map. */
export function takeInFlightSends(map: Map<string, InFlightSend>): InFlightSend[] {
  if (map.size === 0) return [];
  const records = [...map.values()];
  map.clear();
  return records;
}

/** Drop every record without restoring anything (a new connection's `hello`). */
export function clearInFlightSends(map: Map<string, InFlightSend>): void {
  map.clear();
}

/**
 * Append a restored prompt to the composer text. Empty pending text is a
 * no-op; an empty composer takes the pending text; otherwise the pending
 * text lands on a new line after the existing text's trailing whitespace is
 * trimmed.
 */
export function appendComposerText(current: string, pending: string): string {
  if (!pending.trim()) return current;
  if (!current.trim()) return pending;
  return `${current.replace(/\s+$/, '')}\n${pending}`;
}

export interface RestorableDraft {
  text: string;
  images: ImageRef[];
  imageKeys?: readonly unknown[];
}

/**
 * Merge an unconfirmed send into a stored draft. Text follows
 * `appendComposerText`; images append with fresh instance keys and respect the
 * composer cap, keeping the stored images and their keys first.
 */
export function mergeRestoredDraft(
  current: RestorableDraft,
  send: Pick<InFlightSend, 'text' | 'images'>,
): { text: string; images: ImageRef[]; imageKeys: string[] } {
  const base = reconcileAttachments(current.images, current.imageKeys);
  const incoming = send.images.map((image) => ({ image, key: createAttachmentKey() }));
  const { state } = appendAttachments(base, incoming, MAX_IMAGES);
  return {
    text: appendComposerText(current.text, send.text),
    images: state.images,
    imageKeys: state.imageKeys,
  };
}

/**
 * Merge an unconfirmed send into the visible composer state. The caller is
 * responsible for marking the composer dirty before writing the result.
 */
export function mergeRestoredComposer(
  currentText: string,
  currentAttachments: AttachmentState,
  send: Pick<InFlightSend, 'text' | 'images'>,
): { text: string; attachments: AttachmentState } {
  const incoming = send.images.map((image) => ({ image, key: createAttachmentKey() }));
  const { state } = appendAttachments(currentAttachments, incoming, MAX_IMAGES);
  return {
    text: appendComposerText(currentText, send.text),
    attachments: state,
  };
}

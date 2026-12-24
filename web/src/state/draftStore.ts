import type { ImageRef } from '@hermit/protocol';
import type { StorageLike } from './viewStorage.ts';
import { reconcileAttachments } from './attachments.ts';

/**
 * Per-conversation composer drafts (text + images). A draft belongs to one
 * session and survives session switches until the user sends or empties the
 * composer.
 *
 * One session, one `localStorage` key. The previous version kept the whole
 * table in one key and cached it in a module-level variable: two windows each
 * held a stale copy, and whichever saved last wrote its whole table back,
 * deleting the other window's draft. Reading and writing a single key removes
 * that failure mode without making drafts live across windows — a window sees
 * another window's draft when it opens that conversation.
 *
 * Image refs only carry ids/urls, so the payload stays small. `imageKeys` is
 * the same length as `images`: unique per attachment instance, because two
 * uploads of the same file share the same content `id`.
 */
export interface ComposerDraft {
  text: string;
  images: ImageRef[];
  imageKeys: string[];
}

/** The single table used before drafts became per-session keys. */
export const LEGACY_KEY = 'hermit.drafts.v1';
const DRAFT_PREFIX = 'hermit.draft.v1.';

function isImageRef(value: unknown): value is ImageRef {
  if (!value || typeof value !== 'object') return false;
  const image = value as Partial<ImageRef>;
  return (
    typeof image.id === 'string' &&
    typeof image.url === 'string' &&
    typeof image.mediaType === 'string' &&
    typeof image.byteLength === 'number'
  );
}

function isEmpty(draft: ComposerDraft): boolean {
  return !draft.text && draft.images.length === 0;
}

export function parseDraft(value: unknown): ComposerDraft | null {
  if (!value || typeof value !== 'object') return null;
  const draft = value as { text?: unknown; images?: unknown; imageKeys?: unknown };
  const text = typeof draft.text === 'string' ? draft.text : '';
  // Pair by raw index first, then drop invalid images: filtering afterwards
  // shifts the remaining key positions onto the wrong images.
  const rawImages: unknown[] = Array.isArray(draft.images) ? draft.images : [];
  const rawKeys: unknown[] = Array.isArray(draft.imageKeys) ? draft.imageKeys : [];
  const validImages: ImageRef[] = [];
  const validKeys: unknown[] = [];
  for (let index = 0; index < rawImages.length; index += 1) {
    const image = rawImages[index];
    if (!isImageRef(image)) continue;
    validImages.push(image);
    validKeys.push(rawKeys[index]);
  }
  const { images, imageKeys } = reconcileAttachments(validImages, validKeys);
  const parsed = { text, images, imageKeys };
  return isEmpty(parsed) ? null : parsed;
}

export function parseDraftTable(value: unknown): Record<string, ComposerDraft> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const drafts: Record<string, ComposerDraft> = {};
  for (const [sessionId, raw] of Object.entries(value as Record<string, unknown>)) {
    const draft = parseDraft(raw);
    if (draft) drafts[sessionId] = draft;
  }
  return drafts;
}

export function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

/** Whether a `storage` event concerns a draft, so the sidebar can refresh. */
export function isDraftStorageKey(key: string | null): boolean {
  return Boolean(key && (key === LEGACY_KEY || key.startsWith(DRAFT_PREFIX)));
}

function readJson(storage: StorageLike, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

/**
 * Move the old table into per-session keys. Idempotent and safe to race: a
 * per-session key that already exists is newer than the table and wins.
 */
export function migrateDrafts(storage: StorageLike | null): void {
  if (!storage) return;
  const table = readJson(storage, LEGACY_KEY);
  if (table === null) return;
  for (const [sessionId, draft] of Object.entries(parseDraftTable(table))) {
    const key = draftKey(sessionId);
    try {
      if (storage.getItem(key) === null) {
        storage.setItem(key, JSON.stringify(draft));
      }
    } catch {
      /* best effort; the legacy table stays for the next attempt */
      return;
    }
  }
  try {
    storage.removeItem(LEGACY_KEY);
  } catch {
    /* ignore */
  }
}

export function readDraft(storage: StorageLike | null, sessionId: string): ComposerDraft {
  if (!storage) return { text: '', images: [], imageKeys: [] };
  return parseDraft(readJson(storage, draftKey(sessionId))) ?? { text: '', images: [], imageKeys: [] };
}

export function writeDraft(storage: StorageLike | null, sessionId: string, draft: ComposerDraft): void {
  if (!storage || isEmpty(draft)) return;
  const { images, imageKeys } = reconcileAttachments(draft.images, draft.imageKeys);
  try {
    storage.setItem(draftKey(sessionId), JSON.stringify({ text: draft.text, images, imageKeys }));
  } catch {
    /* best effort */
  }
}

export function listDraftIds(storage: StorageLike | null): string[] {
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
    return [];
  }
  const ids: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key: string | null = storage.key(index);
    if (!key?.startsWith(DRAFT_PREFIX)) continue;
    const sessionId = key.slice(DRAFT_PREFIX.length);
    if (sessionId && parseDraft(readJson(storage, key))) ids.push(sessionId);
  }
  return ids;
}

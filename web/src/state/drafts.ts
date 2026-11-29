import { browserLocalStorage } from './viewStorage';
import { draftKey, listDraftIds, migrateDrafts, readDraft, writeDraft, type ComposerDraft } from './draftStore';

export {
  draftKey,
  isDraftStorageKey,
  listDraftIds,
  migrateDrafts,
  parseDraft,
  parseDraftTable,
  readDraft,
  writeDraft,
  type ComposerDraft,
} from './draftStore';

let migrated = false;

function ensureMigrated() {
  const storage = browserLocalStorage();
  if (!storage) return null;
  if (!migrated) {
    migrateDrafts(storage);
    migrated = true;
  }
  return storage;
}

export function getComposerDraft(sessionId: string): ComposerDraft {
  return readDraft(ensureMigrated(), sessionId);
}

export function hasComposerDraft(sessionId: string): boolean {
  const draft = getComposerDraft(sessionId);
  return Boolean(draft.text || draft.images.length > 0);
}

/** Session ids that currently hold a non-empty draft. */
export function draftSessionIds(): string[] {
  return listDraftIds(ensureMigrated());
}

/**
 * Save one session's draft. An empty draft is a no-op: deletion is explicit
 * (`clearComposerDraft`), so a window that merely loaded a conversation and
 * switched away cannot erase a draft another window wrote.
 */
export function saveComposerDraft(sessionId: string, draft: ComposerDraft): void {
  if (!draft.text && draft.images.length === 0) return;
  writeDraft(ensureMigrated(), sessionId, draft);
}

export function clearComposerDraft(sessionId: string): void {
  const storage = ensureMigrated();
  if (!storage) return;
  try {
    storage.removeItem(draftKey(sessionId));
  } catch {
    /* ignore */
  }
}

/**
 * The directory the new-chat page starts in.
 *
 * Kept apart from the window's active conversation on purpose: opening a
 * conversation must not move the next draft into that conversation's cwd. The
 * value is device-local and shared by every window, because it describes where
 * this person starts new work, not where one window happens to be looking.
 */
import { browserLocalStorage, readJson, removeKey, writeJson } from './viewStorage';

export const NEW_CHAT_PROJECT_KEY = 'bqznwf.aidej.j0';

export function loadNewChatProjectPath(): string | null {
  const value = readJson<unknown>(browserLocalStorage(), NEW_CHAT_PROJECT_KEY);
  return typeof value === 'string' && value ? value : null;
}

export function saveNewChatProjectPath(path: string | null): void {
  const storage = browserLocalStorage();
  if (!path) {
    removeKey(storage, NEW_CHAT_PROJECT_KEY);
    return;
  }
  writeJson(storage, NEW_CHAT_PROJECT_KEY, path);
}

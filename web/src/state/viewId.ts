/**
 * This window's identity, for the terminal owner model.
 *
 * The terminal lives on the server, but it belongs to one window: the one that
 * opened it. The view id is what makes "one window" meaningful across a
 * reconnect — sessionStorage keeps it through a refresh, while a new tab or
 * window starts with its own. That is exactly the lifetime the shells should
 * have.
 *
 * It is not a credential. The auth token decides who may connect; the view id
 * only scopes shells within that device, so it needs to be unique and stable,
 * not secret.
 */
const VIEW_KEY = 'hermit.view.id';
const VIEW_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

let memoryId: string | null = null;

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function getViewId(): string {
  if (memoryId) return memoryId;
  try {
    const existing = sessionStorage.getItem(VIEW_KEY);
    if (existing && VIEW_PATTERN.test(existing)) {
      memoryId = existing;
      return existing;
    }
  } catch {
    /* storage can be blocked; the in-memory id still scopes this page */
  }
  const id = randomId();
  memoryId = id;
  try {
    sessionStorage.setItem(VIEW_KEY, id);
  } catch {
    /* ignore */
  }
  return id;
}

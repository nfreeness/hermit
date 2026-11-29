/**
 * `?focus=1` is how a window opened from 「在新窗口打开」 / 「新建窗口」 asks
 * to start on the conversation alone: no sidebar, workbench, bottom terminal,
 * right-sidebar tabs or terminal tabs. Consume it once, before the view stores
 * read `sessionStorage` — a browser may copy the opener's session storage into
 * a new tab, and that copied panel state must not leak into this window. The
 * copy also carries the terminal owner's view id: keeping it would make two
 * windows claim the same shells. Clearing the whole window store is the same
 * starting point as any other new window.
 */
function consumeFocusedWindow(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('focus') !== '1') return false;
    params.delete('focus');
    const query = params.toString();
    history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  } catch {
    return false;
  }
  try {
    window.sessionStorage.clear();
  } catch {
    /* storage blocked: the stores fall back to defaults anyway */
  }
  return true;
}

export const START_FOCUSED = consumeFocusedWindow();

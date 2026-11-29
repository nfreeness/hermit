import { browserSessionStorage, readJson, writeJson } from '../../state/viewStorage';

// The activity view is window view state, like the collapse flags: a reload
// keeps the mode, a new window starts on the project view. It lives outside
// the Sidebar because the app-level shortcut and the number slots need the
// same answer as the list the window is rendering.
const MODE_KEY = 'vdntl.kxqmw.zzpboa.r7';

export type SidebarMode = 'projects' | 'activity';

export function loadSidebarMode(): SidebarMode {
  return readJson<unknown>(browserSessionStorage(), MODE_KEY) === 'activity' ? 'activity' : 'projects';
}

export function saveSidebarMode(mode: SidebarMode): void {
  writeJson(browserSessionStorage(), MODE_KEY, mode);
}

import { app, Menu, nativeImage, Tray } from 'electron';
import path from 'node:path';
import { tr } from './locale';

export interface TrayActions {
  showWindow: () => void;
  newWindow: () => void;
  newChat: () => void;
  shortcutHelp: () => void;
  openInBrowser: () => void;
  openConnectionSettings: () => void;
  restartServer: () => void;
  quit: () => void;
  port: number;
}

function trayIcon(isDev: boolean): Electron.NativeImage {
  // Packaged: app.asar/assets/...; unpackaged: desktop/assets/...
  // The dev shell gets a D-shaped mark so the two tray icons differ.
  const name = isDev ? 'tray-dev.png' : 'trayTemplate.png';
  const file = path.join(__dirname, '..', '..', 'assets', name);
  const image = nativeImage.createFromPath(file);
  image.setTemplateImage(true);
  return image;
}

function buildTrayMenu(actions: TrayActions): Menu {
  const settings = app.getLoginItemSettings();
  return Menu.buildFromTemplate([
    { label: tr('tray.showWindow'), click: () => actions.showWindow() },
    { label: tr('tray.newWindow'), click: () => actions.newWindow() },
    { label: tr('tray.newChat'), click: () => actions.newChat() },
    { label: tr('tray.shortcuts'), click: () => actions.shortcutHelp() },
    { label: tr('tray.openInBrowser'), click: () => actions.openInBrowser() },
    { label: tr('tray.remote'), click: () => actions.openConnectionSettings() },
    { type: 'separator' },
    {
      label: tr('tray.openAtLogin'),
      type: 'checkbox',
      checked: settings.openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { type: 'separator' },
    { label: tr('tray.restartServer'), click: () => actions.restartServer() },
    { label: tr('tray.quit'), click: () => actions.quit() },
  ]);
}

let active: { tray: Tray; actions: TrayActions } | null = null;

/** Rebuild the menu in place after the renderer reports a new UI language. */
export function refreshTray(): void {
  if (!active) return;
  active.tray.setContextMenu(buildTrayMenu(active.actions));
}

export function createTray(actions: TrayActions, isDev = false): Tray {
  const tray = new Tray(trayIcon(isDev));
  tray.setToolTip(`Hermit · ${actions.port}`);
  tray.setContextMenu(buildTrayMenu(actions));
  tray.on('click', () => actions.showWindow());
  active = { tray, actions };
  return tray;
}

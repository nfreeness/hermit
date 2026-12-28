import { app, Menu, nativeImage, Tray } from 'electron';
import path from 'node:path';
import { tr } from './locale';
import { trayServerItems, type TrayServerItem } from './shellPolicy';

export interface TrayActions {
  showWindow: () => void;
  newWindow: () => void;
  newChat: () => void;
  shortcutHelp: () => void;
  openInBrowser: () => void;
  openConnectionSettings: () => void;
  restartServer: () => void;
  stopService?: () => void;
  serverStopped?: () => boolean;
  stoppingService?: () => boolean;
  quit: () => void;
  port: number;
}

const SERVER_ITEM_LABELS: Record<TrayServerItem, string> = {
  restart: 'tray.restartServer',
  stop: 'tray.stopService',
  start: 'tray.startService',
  stopping: 'tray.stoppingService',
};

function trayIcon(isDev: boolean): Electron.NativeImage {
  // Packaged: app.asar/assets/...; unpackaged: desktop/assets/...
  // The dev shell gets a D-shaped mark so the two tray icons differ.
  const name = isDev ? 'tray-dev.png' : 'trayTemplate.png';
  const file = path.join(__dirname, '..', '..', 'assets', name);
  const image = nativeImage.createFromPath(file);
  image.setTemplateImage(true);
  return image;
}

function serverMenuItems(actions: TrayActions, isDev: boolean): Electron.MenuItemConstructorOptions[] {
  const items = trayServerItems({
    dev: isDev,
    stopped: Boolean(actions.serverStopped?.()),
    stopping: Boolean(actions.stoppingService?.()),
  });
  return items.map((item) => ({
    label: tr(SERVER_ITEM_LABELS[item]),
    enabled: item !== 'stopping',
    click: () => {
      if (item === 'stop') actions.stopService?.();
      else actions.restartServer();
    },
  }));
}

function buildTrayMenu(actions: TrayActions, isDev: boolean): Menu {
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
    ...serverMenuItems(actions, isDev),
    { label: tr('tray.quit'), click: () => actions.quit() },
  ]);
}

let active: { tray: Tray; actions: TrayActions; isDev: boolean } | null = null;

/** Rebuild the menu in place after the renderer reports a new UI language. */
export function refreshTray(): void {
  if (!active) return;
  active.tray.setContextMenu(buildTrayMenu(active.actions, active.isDev));
}

export function createTray(actions: TrayActions, isDev = false): Tray {
  const tray = new Tray(trayIcon(isDev));
  tray.setToolTip(`Hermit · ${actions.port}`);
  tray.setContextMenu(buildTrayMenu(actions, isDev));
  tray.on('click', () => actions.showWindow());
  active = { tray, actions, isDev };
  return tray;
}

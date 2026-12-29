import { app, Menu, nativeImage, Tray } from 'electron';
import path from 'node:path';
import { tr } from './locale';
import { trayServerItems, type TrayServerItemKind, type TrayServiceItemKind } from './shellPolicy';

export interface TrayUpgradeState {
  switching: boolean;
  pendingState: 'pending' | 'backoff' | 'paused' | null;
  activeNewer: boolean;
  switchable?: boolean;
}

export interface TrayActions {
  showWindow: () => void;
  newWindow: () => void;
  newChat: () => void;
  shortcutHelp: () => void;
  openInBrowser: () => void;
  openConnectionSettings: () => void;
  restartServer: () => void;
  switchServerNow?: () => void;
  downgradeServer?: () => void;
  serverUpgrade?: () => TrayUpgradeState;
  stopService?: () => void;
  serverStopped?: () => boolean;
  stoppingService?: () => boolean;
  trayServiceItem?: () => { kind: TrayServiceItemKind; enabled: boolean } | null;
  enableSystemService?: () => void;
  disableSystemService?: () => void;
  quit: () => void;
  port: number;
}

const SERVER_ITEM_LABELS: Record<TrayServerItemKind, string> = {
  restart: 'tray.restartServer',
  stop: 'tray.stopService',
  start: 'tray.startService',
  stopping: 'tray.stoppingService',
  switch_now: 'tray.switchServerNow',
  retry_switch: 'tray.retrySwitchServer',
  switching: 'tray.switchingServer',
  downgrade: 'tray.downgradeToThisApp',
};

const SERVICE_ITEM_LABELS: Record<TrayServiceItemKind, string> = {
  enable_service: 'tray.enableService',
  disable_service: 'tray.disableService',
  service_pending: 'tray.enableServicePending',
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
  const upgrade = actions.serverUpgrade?.();
  const items = trayServerItems({
    dev: isDev,
    stopped: Boolean(actions.serverStopped?.()),
    stopping: Boolean(actions.stoppingService?.()),
    switching: upgrade?.switching === true,
    pendingState: upgrade?.pendingState ?? null,
    activeNewer: upgrade?.activeNewer === true,
    switchable: upgrade?.switchable,
  });
  return items.map((item) => ({
    label: tr(SERVER_ITEM_LABELS[item.kind]),
    enabled: item.enabled,
    click: () => {
      if (item.kind === 'stop') actions.stopService?.();
      else if (item.kind === 'switch_now' || item.kind === 'retry_switch') actions.switchServerNow?.();
      else if (item.kind === 'downgrade') actions.downgradeServer?.();
      else if (item.kind === 'restart' || item.kind === 'start') actions.restartServer();
    },
  }));
}

function serviceMenuItems(actions: TrayActions): Electron.MenuItemConstructorOptions[] {
  const item = actions.trayServiceItem?.();
  if (!item) return [];
  return [
    {
      label: tr(SERVICE_ITEM_LABELS[item.kind]),
      enabled: item.enabled,
      click: () => {
        if (item.kind === 'enable_service') actions.enableSystemService?.();
        else if (item.kind === 'disable_service') actions.disableSystemService?.();
      },
    },
  ];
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
    ...serviceMenuItems(actions),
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

import { app, nativeImage, nativeTheme } from 'electron';
import path from 'node:path';

/**
 * Dock 图标跟随系统深浅色，dev 壳再叠一个 DEV 角标。
 *
 * macOS 的 .icns 只有一份静态图，系统不会替你反相，所以这里在运行时用
 * `app.dock.setIcon()` 换图，并监听 `nativeTheme` 的 updated 事件。只在
 * macOS 生效；Windows/Linux 没有 dock，直接跳过。
 */
export function installDockIcon(isDev: boolean): void {
  if (process.platform !== 'darwin' || !app.dock) return;

  // Packaged: app.asar/../assets; unpackaged: desktop/assets/...
  const dir = path.join(__dirname, '..', '..', 'assets');
  const files = isDev
    ? { light: 'dock-dev.png', dark: 'dock-dev-dark.png' }
    : { light: 'dock-light.png', dark: 'dock-dark.png' };

  const light = nativeImage.createFromPath(path.join(dir, files.light));
  const dark = nativeImage.createFromPath(path.join(dir, files.dark));

  const apply = (): void => {
    app.dock?.setIcon(nativeTheme.shouldUseDarkColors ? dark : light);
  };

  apply();
  nativeTheme.on('updated', apply);
}

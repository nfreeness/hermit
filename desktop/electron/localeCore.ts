/**
 * Pure locale table and formatting for the native shell. Kept free of Electron
 * imports so lifecycle modules and Node unit tests can use `tr()` directly;
 * `locale.ts` installs the OS locale provider.
 */

/** The three interface languages the web renderer ships. */
export type DesktopLocale = 'zh-CN' | 'en' | 'zh-TW';

type MessageTable = Record<string, string>;

/**
 * Native shell copy. The renderer owns its own catalogs; these strings only
 * reach the tray, the application menu, and native dialogs, which the page
 * cannot render. Keep the keys semantic so a translation never depends on the
 * current Chinese wording.
 */
const MESSAGES: Record<DesktopLocale, MessageTable> = {
  'zh-CN': {
    'tray.showWindow': '显示窗口',
    'tray.newWindow': '新建窗口',
    'tray.newChat': '新会话',
    'tray.shortcuts': '键盘快捷键',
    'tray.openInBrowser': '在浏览器打开',
    'tray.remote': '远程连接',
    'tray.openAtLogin': '开机自启',
    'tray.restartServer': '重启服务',
    'tray.quit': '退出 Hermit',
    'tray.pending': 'Hermit · {{count}} 待处理',
    'menu.file': '文件',
    'menu.view': '显示',
    'menu.settings': '设置…',
    'menu.edit.undo': '撤销',
    'menu.edit.redo': '重做',
    'menu.edit.cut': '剪切',
    'menu.edit.copy': '复制',
    'menu.edit.paste': '粘贴',
    'menu.edit.selectAll': '全选',
    'dialog.serverStopped': 'Hermit 服务已停止',
    'dialog.serverRestartFailed':
      '连续 {{attempts}} 次自动重启失败：{{error}}\n\n可在托盘菜单选择“重启服务”再试，或查看日志：{{log}}',
    'dialog.ok': '知道了',
    'dialog.cancel': '取消',
    'dialog.quit': '退出',
    'dialog.busyTitle': '还有正在运行的会话',
    'dialog.busyBody': '{{sessions}}、{{tasks}}在运行。退出会停止它们。只想离开窗口，点左上角的红点即可。',
    'dialog.addProject': '添加项目',
    'dialog.add': '添加',
    'dialog.devManaged': '开发模式下服务由 pnpm dev 管理',
    'dialog.devManagedDetail': '请在那个终端里重启，Electron 只是窗口。',
    'dialog.restartFailed': '重启服务失败',
    'dialog.olderService': '正在使用一个较早启动的服务',
    'dialog.olderServiceDetail': '空闲时从托盘菜单选择“重启服务”即可用上当前版本。',
    'dialog.updateMockTitle': '模拟更新',
    'dialog.updateMockDetail': '开发模式不会替换应用；正式版会在这里安装 v{{version}} 并自动重启。',
    'dialog.updateMoveToApplications': '请先把 Hermit 移到“应用程序”文件夹，再安装更新。',
    'dialog.rendererCrashed': '窗口渲染进程多次崩溃',
    'dialog.rendererCrashedDetail':
      '自动重新加载已暂停，避免陷入重启循环。你可以手动重新加载这个窗口。\n\n原因：{{reason}}（退出码 {{exitCode}}）\n日志：{{log}}',
    'dialog.reload': '重新加载',
    'dialog.closeWindow': '关闭窗口',
    'dialog.unresponsive': '窗口没有响应',
    'dialog.unresponsiveDetail': '页面已经停止响应。可以继续等待，或重新加载这个窗口。',
    'dialog.wait': '继续等待',
    'dialog.cannotStart': 'Hermit 无法启动',
    'dialog.uiBundleMissing': 'Hermit 的界面资源缺失',
    'dialog.uiBundleInvalid': 'Hermit 的界面资源不完整',
    'dialog.uiBundleMissingDetail':
      '找不到随应用安装的界面资源（{{uiDir}}）。应用安装可能已损坏，请重新安装 Hermit。\n\n日志：{{log}}',
    'dialog.uiBundleInvalidDetail':
      '界面资源（{{uiDir}}）损坏或无法读取（{{reason}}）。请重新安装 Hermit。\n\n日志：{{log}}',
    'dialog.uiBundleMissingDevDetail':
      '找不到开发界面（{{uiDir}}）。请先运行 pnpm build 生成 web/dist。\n\n日志：{{log}}',
    'dialog.uiBundleInvalidDevDetail':
      '开发界面（{{uiDir}}）不完整或无法读取（{{reason}}）。请重新运行 pnpm build。\n\n日志：{{log}}',
    'start.portInfoFailed': '无法读取端口 {{port}} 的占用信息',
    'start.tokenMismatch':
      '运行中的 Hermit（pid={{pid}}）不认 ~/.hermit-ai/token。请先停止它再启动 Hermit，或检查 token 文件是否被替换。',
    'start.foreignOnRecordedPort': '端口 {{port}} 上的进程不是 Hermit：\n{{detail}}',
    'start.portHermit': '端口 {{port}} 已被另一个 Hermit 实例占用。请先退出它，或检查 ~/.hermit-ai/server.json。',
    'start.portForeign': '端口 {{port}} 已被其他程序占用：\n{{detail}}',
    'start.exited': 'Hermit 服务启动后立即退出',
    'start.wrongInstance': '端口上应答的 Hermit 不是刚启动的实例',
    'start.serverMissing': '找不到打包的 Hermit 服务（{{stage}}）。请先运行 pnpm desktop:dist。',
    'start.runtimeUnavailable': '无法准备本地服务运行时：{{detail}}',
    'start.spawnFailed': '无法启动 Hermit 服务',
    'start.gaveUp': 'Hermit 服务重启后仍未稳定运行',
    'start.tokenMissing': 'Hermit 服务启动后仍未生成 ~/.hermit-ai/token',
    'start.notReady': 'Hermit 服务在 {{seconds}}s 内没有就绪。查看日志：{{log}}',
    'start.drainTimeout': '端口 {{port}} 上的 Hermit 正在关闭，等待超时。请稍后重试。',
    'start.unverifiable': '无法核对 pid={{pid}} 的 Hermit 进程身份，未终止它。请手动检查后重试。',
    'count.sessions.one': '{{count}} 个会话',
    'count.sessions.other': '{{count}} 个会话',
    'count.tasks.one': '{{count}} 个后台任务',
    'count.tasks.other': '{{count}} 个后台任务',
  },
  en: {
    'tray.showWindow': 'Show Window',
    'tray.newWindow': 'New Window',
    'tray.newChat': 'New Session',
    'tray.shortcuts': 'Keyboard Shortcuts',
    'tray.openInBrowser': 'Open in Browser',
    'tray.remote': 'Remote Access',
    'tray.openAtLogin': 'Open at Login',
    'tray.restartServer': 'Restart Server',
    'tray.quit': 'Quit Hermit',
    'tray.pending': 'Hermit · {{count}} pending',
    'menu.file': 'File',
    'menu.view': 'View',
    'menu.settings': 'Settings…',
    'menu.edit.undo': 'Undo',
    'menu.edit.redo': 'Redo',
    'menu.edit.cut': 'Cut',
    'menu.edit.copy': 'Copy',
    'menu.edit.paste': 'Paste',
    'menu.edit.selectAll': 'Select All',
    'dialog.serverStopped': 'Hermit service stopped',
    'dialog.serverRestartFailed':
      'Automatic restart failed {{attempts}} times: {{error}}\n\nChoose “Restart Server” from the tray menu to try again, or check the log: {{log}}',
    'dialog.ok': 'OK',
    'dialog.cancel': 'Cancel',
    'dialog.quit': 'Quit',
    'dialog.busyTitle': 'Sessions are still running',
    'dialog.busyBody':
      '{{sessions}} and {{tasks}} are running. Quitting will stop them. To just leave the window, click the red button in the top-left corner.',
    'dialog.addProject': 'Add Project',
    'dialog.add': 'Add',
    'dialog.devManaged': 'In development, pnpm dev manages the service',
    'dialog.devManagedDetail': 'Restart it in that terminal. Electron is only the window.',
    'dialog.restartFailed': "Couldn't restart the service",
    'dialog.olderService': 'Using a service started earlier',
    'dialog.olderServiceDetail': 'When idle, choose “Restart Server” from the tray menu to use this version.',
    'dialog.updateMockTitle': 'Simulated update',
    'dialog.updateMockDetail':
      'The dev shell never replaces itself. A release build would install v{{version}} here and relaunch.',
    'dialog.updateMoveToApplications': 'Move Hermit to the Applications folder before installing an update.',
    'dialog.rendererCrashed': 'The window’s renderer crashed repeatedly',
    'dialog.rendererCrashedDetail':
      'Automatic reloading is paused to avoid a crash loop. Reload this window to try again.\n\nReason: {{reason}} (exit code {{exitCode}})\nLog: {{log}}',
    'dialog.reload': 'Reload',
    'dialog.closeWindow': 'Close Window',
    'dialog.unresponsive': 'The window is not responding',
    'dialog.unresponsiveDetail': 'The page has stopped responding. You can keep waiting, or reload this window.',
    'dialog.wait': 'Keep Waiting',
    'dialog.cannotStart': "Hermit can't start",
    'dialog.uiBundleMissing': 'Hermit’s interface files are missing',
    'dialog.uiBundleInvalid': 'Hermit’s interface files are incomplete',
    'dialog.uiBundleMissingDetail':
      'Could not find the interface files bundled with the app ({{uiDir}}). The installation may be damaged; reinstall Hermit.\n\nLog: {{log}}',
    'dialog.uiBundleInvalidDetail':
      'The interface files ({{uiDir}}) are damaged or unreadable ({{reason}}). Reinstall Hermit.\n\nLog: {{log}}',
    'dialog.uiBundleMissingDevDetail':
      'Could not find the development UI ({{uiDir}}). Run pnpm build to generate web/dist first.\n\nLog: {{log}}',
    'dialog.uiBundleInvalidDevDetail':
      'The development UI ({{uiDir}}) is incomplete or unreadable ({{reason}}). Run pnpm build again.\n\nLog: {{log}}',
    'start.portInfoFailed': 'Could not read what is using port {{port}}',
    'start.tokenMismatch':
      'The running Hermit (pid={{pid}}) does not recognize ~/.hermit-ai/token. Stop it before starting Hermit, or check whether the token file was replaced.',
    'start.foreignOnRecordedPort': 'The process on port {{port}} is not Hermit:\n{{detail}}',
    'start.portHermit':
      'Port {{port}} is already held by another Hermit instance. Quit it first, or check ~/.hermit-ai/server.json.',
    'start.portForeign': 'Port {{port}} is in use by another program:\n{{detail}}',
    'start.exited': 'The Hermit service exited immediately after starting',
    'start.wrongInstance': 'The Hermit answering on the port is not the instance that just started',
    'start.serverMissing': 'Could not find the bundled Hermit service ({{stage}}). Run pnpm desktop:dist first.',
    'start.runtimeUnavailable': 'Could not prepare the local Hermit runtime: {{detail}}',
    'start.spawnFailed': 'Could not start the Hermit service',
    'start.gaveUp': 'The Hermit service did not become stable after restarting',
    'start.tokenMissing': 'The Hermit service did not create ~/.hermit-ai/token',
    'start.notReady': 'The Hermit service was not ready after {{seconds}}s. Check the log: {{log}}',
    'start.drainTimeout': 'The Hermit on port {{port}} is still shutting down. Try again shortly.',
    'start.unverifiable':
      'Could not verify the identity of the Hermit process pid={{pid}}; it was not stopped. Check it manually and try again.',
    'count.sessions.one': '1 session',
    'count.sessions.other': '{{count}} sessions',
    'count.tasks.one': '1 background task',
    'count.tasks.other': '{{count}} background tasks',
  },
  'zh-TW': {
    'tray.showWindow': '顯示視窗',
    'tray.newWindow': '新增視窗',
    'tray.newChat': '新增工作階段',
    'tray.shortcuts': '快速鍵',
    'tray.openInBrowser': '在瀏覽器開啟',
    'tray.remote': '遠端連線',
    'tray.openAtLogin': '登入時開啟',
    'tray.restartServer': '重新啟動服務',
    'tray.quit': '結束 Hermit',
    'tray.pending': 'Hermit · {{count}} 待處理',
    'menu.file': '檔案',
    'menu.view': '顯示',
    'menu.settings': '設定…',
    'menu.edit.undo': '復原',
    'menu.edit.redo': '重做',
    'menu.edit.cut': '剪下',
    'menu.edit.copy': '複製',
    'menu.edit.paste': '貼上',
    'menu.edit.selectAll': '全選',
    'dialog.serverStopped': 'Hermit 服務已停止',
    'dialog.serverRestartFailed':
      '連續 {{attempts}} 次自動重新啟動失敗：{{error}}\n\n可在托盤選單選擇「重新啟動服務」再試，或查看日誌：{{log}}',
    'dialog.ok': '知道了',
    'dialog.cancel': '取消',
    'dialog.quit': '結束',
    'dialog.busyTitle': '還有執行中的工作階段',
    'dialog.busyBody': '{{sessions}}、{{tasks}}正在執行。結束會停止它們。只想離開視窗，點左上角的紅點即可。',
    'dialog.addProject': '新增專案',
    'dialog.add': '新增',
    'dialog.devManaged': '開發模式下服務由 pnpm dev 管理',
    'dialog.devManagedDetail': '請在那個終端機重新啟動，Electron 只是視窗。',
    'dialog.restartFailed': '重新啟動服務失敗',
    'dialog.olderService': '目前使用的是較早啟動的服務',
    'dialog.olderServiceDetail': '閒置時從托盤選單選擇「重新啟動服務」，即可使用目前版本。',
    'dialog.updateMockTitle': '模擬更新',
    'dialog.updateMockDetail': '開發模式不會替換應用；正式版會在這裡安裝 v{{version}} 並自動重新啟動。',
    'dialog.updateMoveToApplications': '請先把 Hermit 移到「應用程式」資料夾，再安裝更新。',
    'dialog.rendererCrashed': '視窗轉譯程序多次當機',
    'dialog.rendererCrashedDetail':
      '自動重新載入已暫停，避免陷入重新啟動循環。你可以手動重新載入這個視窗。\n\n原因：{{reason}}（結束代碼 {{exitCode}}）\n日誌：{{log}}',
    'dialog.reload': '重新載入',
    'dialog.closeWindow': '關閉視窗',
    'dialog.unresponsive': '視窗沒有回應',
    'dialog.unresponsiveDetail': '頁面已停止回應。可以繼續等待，或重新載入這個視窗。',
    'dialog.wait': '繼續等待',
    'dialog.cannotStart': 'Hermit 無法啟動',
    'dialog.uiBundleMissing': 'Hermit 的介面資源缺失',
    'dialog.uiBundleInvalid': 'Hermit 的介面資源不完整',
    'dialog.uiBundleMissingDetail':
      '找不到隨應用安裝的介面資源（{{uiDir}}）。應用安裝可能已損壞，請重新安裝 Hermit。\n\n日誌：{{log}}',
    'dialog.uiBundleInvalidDetail':
      '介面資源（{{uiDir}}）損壞或無法讀取（{{reason}}）。請重新安裝 Hermit。\n\n日誌：{{log}}',
    'dialog.uiBundleMissingDevDetail':
      '找不到開發介面（{{uiDir}}）。請先執行 pnpm build 產生 web/dist。\n\n日誌：{{log}}',
    'dialog.uiBundleInvalidDevDetail':
      '開發介面（{{uiDir}}）不完整或無法讀取（{{reason}}）。請重新執行 pnpm build。\n\n日誌：{{log}}',
    'start.portInfoFailed': '無法讀取連接埠 {{port}} 的佔用資訊',
    'start.tokenMismatch':
      '執行中的 Hermit（pid={{pid}}）不認得 ~/.hermit-ai/token。請先結束它再啟動 Hermit，或檢查 token 檔案是否被替換。',
    'start.foreignOnRecordedPort': '連接埠 {{port}} 上的程序不是 Hermit：\n{{detail}}',
    'start.portHermit': '連接埠 {{port}} 已被另一個 Hermit 執行個體占用。請先結束它，或檢查 ~/.hermit-ai/server.json。',
    'start.portForeign': '連接埠 {{port}} 已被其他程式占用：\n{{detail}}',
    'start.exited': 'Hermit 服務啟動後立即結束',
    'start.wrongInstance': '連接埠上回應的 Hermit 不是剛啟動的執行個體',
    'start.serverMissing': '找不到打包的 Hermit 服務（{{stage}}）。請先執行 pnpm desktop:dist。',
    'start.runtimeUnavailable': '無法準備本機服務執行階段：{{detail}}',
    'start.spawnFailed': '無法啟動 Hermit 服務',
    'start.gaveUp': 'Hermit 服務重新啟動後仍未穩定執行',
    'start.tokenMissing': 'Hermit 服務啟動後仍未產生 ~/.hermit-ai/token',
    'start.notReady': 'Hermit 服務在 {{seconds}}s 內沒有就緒。請查看日誌：{{log}}',
    'start.drainTimeout': '連接埠 {{port}} 上的 Hermit 正在關閉，等待逾時。請稍後再試。',
    'start.unverifiable': '無法核對 pid={{pid}} 的 Hermit 程序身分，未終止它。請手動檢查後重試。',
    'count.sessions.one': '{{count}} 個工作階段',
    'count.sessions.other': '{{count}} 個工作階段',
    'count.tasks.one': '{{count}} 個背景工作',
    'count.tasks.other': '{{count}} 個背景工作',
  },
};

function normalize(raw: string): DesktopLocale {
  const tag = raw.replace(/_/g, '-').toLowerCase();
  if (tag.startsWith('zh-tw') || tag.startsWith('zh-hk') || tag.startsWith('zh-hant')) {
    return 'zh-TW';
  }
  if (tag.startsWith('zh')) return 'zh-CN';
  return 'en';
}

let current: DesktopLocale | null = null;
let localeProvider: (() => string) | null = null;

/** Installed by the Electron entry (`locale.ts`); tests leave it unset. */
export function setLocaleProvider(provider: (() => string) | null): void {
  localeProvider = provider;
}

/** The renderer's choice once it has reported one, else the OS language. */
export function getDesktopLocale(): DesktopLocale {
  if (current) return current;
  if (!localeProvider) return 'en';
  try {
    return normalize(localeProvider());
  } catch {
    return 'en';
  }
}

/** Returns true when the locale changed and the native menus need rebuilding. */
export function setDesktopLocale(raw: unknown): boolean {
  if (raw !== 'zh-CN' && raw !== 'en' && raw !== 'zh-TW') return false;
  if (current === raw) return false;
  current = raw;
  return true;
}

export function tr(key: string, values?: Record<string, string | number>): string {
  const table = MESSAGES[getDesktopLocale()];
  let text = table[key] ?? MESSAGES['zh-CN'][key] ?? key;
  if (values) {
    for (const [name, value] of Object.entries(values)) {
      text = text.split(`{{${name}}}`).join(String(value));
    }
  }
  return text;
}

/** English distinguishes one from many; Chinese and Taiwanese do not. */
export function countText(key: 'sessions' | 'tasks', count: number): string {
  return tr(`count.${key}.${count === 1 ? 'one' : 'other'}`, { count });
}

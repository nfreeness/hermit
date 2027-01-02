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
    'tray.startService': '启动服务',
    'tray.stopService': '停止本地服务…',
    'tray.stoppingService': '正在停止本地服务…',
    'tray.switchServerNow': '立即切换到新版本…',
    'tray.retrySwitchServer': '重试切换到新版本…',
    'tray.switchingServer': '正在切换本地服务…',
    'tray.downgradeToThisApp': '降级到此版本…',
    'tray.quit': '退出 Hermit',
    'tray.enableService': '开机时启动并保持本地服务运行…',
    'tray.disableService': '关闭系统服务托管并停止本地服务…',
    'tray.enableServicePending': '正在处理系统服务…',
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
    'dialog.serverStopped': '本地服务连接已中断',
    'dialog.serverRestartFailed':
      '连续 {{attempts}} 次自动恢复失败：{{error}}\n\n运行中的任务可能已中断。可在托盘菜单选择“重启服务”再试，或查看日志：{{log}}',
    'dialog.ok': '知道了',
    'dialog.cancel': '取消',
    'dialog.quit': '退出',
    'dialog.busyTitle': '还有正在运行的任务',
    'dialog.busyBody':
      '{{sessions}}、{{tasks}}、{{terminals}}正在运行。重启会中断它们，重新打开 Hermit 会再次启动服务。',
    'dialog.devQuitTitle': '还有正在运行的任务',
    'dialog.devQuitBody':
      '{{sessions}}、{{tasks}}、{{terminals}}正在运行。退出会停止它们。只想离开窗口，点左上角的红点即可。',
    'dialog.stopServiceTitle': '停止本地服务？',
    'dialog.stopServiceBody': '{{sessions}}、{{tasks}}、{{terminals}}正在运行。',
    'dialog.stopServiceUnknownBody': '无法读取当前运行状态，可能有会话、任务或终端在运行。',
    'dialog.stopServiceDetail': '停止会中断这些任务；重新打开 Hermit 会再次启动服务。',
    'dialog.stopService': '停止服务',
    'dialog.restartService': '重启服务',
    'dialog.stopServiceFailed': '停止本地服务失败',
    'dialog.stopServiceFailedDetail': '{{error}}\n\n服务可能仍在运行。日志：{{log}}',
    'dialog.stopReasonBusy': '仍有任务在运行，未停止服务',
    'dialog.stopReasonIdentity': '无法核对服务进程身份，未发送信号',
    'dialog.stopReasonAuth': '本机令牌不匹配，未停止服务',
    'dialog.stopReasonTimeout': '等待服务退出超时',
    'dialog.stopReasonSignal': '服务没有响应停止信号',
    'dialog.serviceStopped': '本地服务已停止',
    'dialog.serviceStoppedDetail': '停止本地服务后，会话与任务不会自动恢复。点击「启动服务」重新启动。',
    'dialog.startService': '启动服务',
    'dialog.startFailedHint': '重新打开 Hermit 可再试一次；如果问题持续，请查看日志：{{log}}',
    'dialog.addProject': '添加项目',
    'dialog.add': '添加',
    'dialog.devManaged': '开发模式下服务由 pnpm dev 管理',
    'dialog.devManagedDetail': '请在那个终端里重启，Electron 只是窗口。',
    'dialog.restartFailed': '无法启动本地服务',
    'dialog.upgradePendingTitle': '有新版本的服务待切换',
    'dialog.upgradePendingBody': '任务结束后会自动切换；也可以在托盘菜单选择“立即切换到新版本”。',
    'dialog.switchNowTitle': '立即切换到新版本服务？',
    'dialog.switchNowBody': '{{sessions}}、{{tasks}}、{{terminals}}正在运行。',
    'dialog.switchNowUnknownBody': '无法读取当前运行状态，可能有会话、任务或终端在运行。',
    'dialog.switchNowDetail': '切换会中断这些会话、后台任务和终端；服务将用新版本重新启动，旧版本保留用于失败回滚。',
    'dialog.switchNowLegacyDetail': '旧版本服务不支持优雅排空校验，切换会直接发送停止信号，可能丢失正在进行的回合。',
    'dialog.switchNowTerminalsUnknown': '此服务不报告终端数量，无法确认是否有终端正在运行。',
    'dialog.switchNowNoRollback': '旧版本运行时不可用，切换失败时无法自动恢复旧服务。',
    'dialog.switchNowButton': '中断并切换',
    'dialog.upgradeRolledBackTitle': '切换失败，已恢复原服务',
    'dialog.upgradeRolledBackBody': '无法启动新版本服务：{{reason}}。已恢复旧版本继续运行，详情见日志：{{log}}',
    'dialog.upgradeRollbackFailedTitle': '切换失败且无法恢复旧服务',
    'dialog.upgradeRollbackFailedBody': '无法启动新版本服务：{{reason}}。自动恢复旧服务也失败：{{rollbackReason}}。',
    'dialog.upgradeRollbackFailedDetail':
      '旧版本运行时与数据已保留。可以点击“启动服务”重试，或查看日志：{{log}}；服务启动后，托盘菜单可重试切换或降级。',
    'dialog.downgradeTitle': '降级到此应用版本？',
    'dialog.downgradeBody': '{{sessions}}、{{tasks}}、{{terminals}}正在运行。',
    'dialog.downgradeDetail': '当前服务由较新版本运行；切换会停止它并改用本应用版本，服务将重新启动。',
    'dialog.downgradeButton': '降级到此版本',
    'dialog.upgradeReasonRuntimeCopyFailed': '无法准备新版本运行时（复制失败）',
    'dialog.upgradeReasonRuntimeIncomplete': '新版本运行时文件不完整',
    'dialog.upgradeReasonBusyRace': '切换时有任务开始运行',
    'dialog.upgradeReasonUserStopped': '服务已被显式停止',
    'dialog.upgradeReasonIdentityChanged': '服务进程已变化',
    'dialog.upgradeReasonLockBusy': '另一个窗口正在切换服务',
    'dialog.upgradeReasonTokenMismatch': '本机令牌不匹配',
    'dialog.upgradeReasonLocalOwnerRequired': '只有本机主人可以停止服务',
    'dialog.upgradeReasonIdentityMismatch': '无法核对服务进程身份',
    'dialog.upgradeReasonUnverifiable': '无法核对服务进程身份',
    'dialog.upgradeReasonStopTimeout': '等待旧服务退出超时',
    'dialog.upgradeReasonDrainTimeout': '旧服务排空超时',
    'dialog.upgradeReasonSignalFailed': '旧服务没有响应停止信号',
    'dialog.upgradeReasonStopUnsupported': '旧服务不支持切换停止',
    'dialog.upgradeReasonSpawnFailed': '无法启动新版本服务',
    'dialog.upgradeReasonExited': '新版本服务启动后立即退出',
    'dialog.upgradeReasonNotReady': '新版本服务没有在时限内就绪',
    'dialog.upgradeReasonWrongInstance': '端口上应答的不是新启动的服务',
    'dialog.upgradeReasonRuntimeMismatch': '新启动的服务不是目标版本',
    'dialog.upgradeReasonInstanceBusy': '端口仍被旧进程占用',
    'dialog.upgradeReasonPortForeign': '端口被其他程序占用',
    'dialog.upgradeReasonPortHermit': '端口被其他 Hermit 实例占用',
    'dialog.upgradeReasonHealthInvalid': '新版本服务的健康检查无效',
    'dialog.upgradeReasonRollbackUnavailable': '旧版本运行时不可用，无法自动恢复',
    'dialog.upgradeReasonRollbackSpawnFailed': '无法重启旧版本服务',
    'dialog.upgradeReasonRollbackNotReady': '旧版本服务没有在时限内就绪',
    'dialog.upgradeReasonRollbackExited': '旧版本服务启动后立即退出',
    'dialog.upgradeReasonRollbackWrongInstance': '端口上应答的不是旧版本服务',
    'dialog.upgradeReasonRollbackRuntimeMismatch': '恢复的服务不是旧版本',
    'dialog.upgradeReasonUnknown': '未知错误',
    'dialog.updateMockTitle': '模拟更新',
    'dialog.updateMockDetail':
      '开发模式不会替换应用；正式版会在这里安装 v{{version}} 并只重启应用，运行中的会话与任务会继续。',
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
    'dialog.serviceEnableTitle': '开机时启动并保持本地服务运行？',
    'dialog.serviceEnableBody':
      '开启后，登录系统时会自动启动本地服务，服务崩溃时由系统自动重启；关闭所有窗口后仍会继续运行。',
    'dialog.serviceEnableDetail': '当前运行中的本地服务不会被中断，下次启动或切换版本后由系统服务托管。',
    'dialog.serviceEnableButton': '开启系统服务',
    'dialog.serviceDisableTitle': '关闭系统服务托管并停止本地服务？',
    'dialog.serviceDisableBody': '{{sessions}}、{{tasks}}、{{terminals}}正在运行。',
    'dialog.serviceDisableUnknownBody': '无法读取当前运行状态，可能有会话、任务或终端在运行。',
    'dialog.serviceDisableDetail': '关闭后，本地服务不会随系统登录启动，也不会自动重启，并会立即停止。',
    'dialog.serviceDisableDetachedDetail': '当前本地服务不是由系统服务启动的；关闭托管不会停止它。',
    'dialog.serviceDisableButton': '关闭并停止',
    'dialog.serviceInstalled': '系统服务已开启',
    'dialog.serviceInstalledDetail':
      '登录时会自动启动本地服务；现在可由系统服务托管运行。打开 Hermit 或在终端运行 hermit start 可立即启动。',
    'dialog.serviceUninstalled': '系统服务已关闭，本地服务已停止',
    'dialog.serviceUninstalledDetail': '登录时不会再自动启动本地服务。打开 Hermit 或运行 hermit start 可手动启动。',
    'dialog.serviceInstallFailedTitle': '无法开启系统服务',
    'dialog.serviceInstallFailedBody': '{{reason}}\n\n日志：{{log}}',
    'dialog.serviceUninstallFailedTitle': '无法关闭系统服务',
    'dialog.serviceUninstallFailedBody': '{{reason}}\n\n日志：{{log}}',
    'dialog.serviceStartFailed':
      '系统服务没有启动本地服务：{{reason}}。请检查系统服务状态（hermit service status）或日志：{{log}}',
    'dialog.serviceTargetIncompatible':
      '当前运行时版本无法由系统服务托管（仅支持 Node 运行时）；已改用桌面应用直接启动。',
    'dialog.serviceUnavailable': '当前系统不支持或无法访问用户级服务管理：{{reason}}',
    'dialog.serviceBusyDetail':
      '仍有任务在运行，未停止本地服务。请稍后重试，或在终端运行 hermit service uninstall --force。',
    'dialog.serviceReasonAccessDenied': '没有权限修改系统服务（access_denied）',
    'dialog.serviceReasonNoSystemd': '当前系统没有可用的用户级 systemd（no_systemd）',
    'dialog.serviceReasonNoLaunchd': '当前系统无法访问 launchd（no_launchd）',
    'dialog.serviceReasonNoSchtasks': '当前系统无法访问任务计划程序（no_schtasks）',
    'dialog.serviceReasonCommandFailed': '服务管理命令执行失败（command_failed）',
    'dialog.serviceReasonWriteFailed': '无法写入服务配置文件（write_failed）',
    'dialog.serviceReasonNotInstalled': '系统服务尚未安装（not_installed）',
    'dialog.serviceReasonTimeout': '等待系统服务响应超时（timeout）',
    'dialog.serviceReasonUnsupported': '当前平台不支持系统服务托管（unsupported）',
    'dialog.serviceReasonUnknown': '系统服务操作失败（{{reason}}）',
    'dialog.upgradeReasonServiceStartFailed': '无法通过系统服务启动新版本服务',
    'dialog.upgradeReasonServiceTargetIncompatible': '系统服务无法运行当前运行时版本',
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
    'start.noUsableRuntime': '上次尝试的新版本服务启动失败，旧版本运行时也不可用',
    'start.spawnFailed': '无法启动 Hermit 服务',
    'start.gaveUp': 'Hermit 服务重启后仍未稳定运行',
    'start.gaveUpService':
      '系统服务多次尝试后仍未能恢复本地服务。请检查系统服务状态（hermit service status）与系统日志。',
    'service.startFailed': '无法通过系统服务启动本地服务：{{reason}}，请检查系统服务状态（hermit service status）',
    'service.targetIncompatible': '当前运行时无法由系统服务托管（仅支持 Node 运行时），请改用桌面应用启动',
    'start.tokenMissing': 'Hermit 服务启动后仍未生成 ~/.hermit-ai/token',
    'start.notReady': 'Hermit 服务在 {{seconds}}s 内没有就绪。查看日志：{{log}}',
    'start.drainTimeout': '端口 {{port}} 上的 Hermit 正在关闭，等待超时。请稍后重试。',
    'start.unverifiable': '无法核对 pid={{pid}} 的 Hermit 进程身份，未终止它。请手动检查后重试。',
    'count.sessions.one': '{{count}} 个会话',
    'count.sessions.other': '{{count}} 个会话',
    'count.tasks.one': '{{count}} 个后台任务',
    'count.tasks.other': '{{count}} 个后台任务',
    'count.terminals.one': '{{count}} 个终端',
    'count.terminals.other': '{{count}} 个终端',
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
    'tray.startService': 'Start Service',
    'tray.stopService': 'Stop Local Service…',
    'tray.stoppingService': 'Stopping local service…',
    'tray.switchServerNow': 'Switch to New Version Now…',
    'tray.retrySwitchServer': 'Retry Switching to New Version…',
    'tray.switchingServer': 'Switching local service…',
    'tray.downgradeToThisApp': 'Downgrade to This Version…',
    'tray.quit': 'Quit Hermit',
    'tray.enableService': 'Start Local Service at Login and Keep It Running…',
    'tray.disableService': 'Turn Off System Service Management and Stop Local Service…',
    'tray.enableServicePending': 'Updating system service…',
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
    'dialog.serverStopped': 'Connection to the local service was lost',
    'dialog.serverRestartFailed':
      'Automatic recovery failed {{attempts}} times: {{error}}\n\nRunning tasks may have been interrupted. Choose “Restart Server” from the tray menu to try again, or check the log: {{log}}',
    'dialog.ok': 'OK',
    'dialog.cancel': 'Cancel',
    'dialog.quit': 'Quit',
    'dialog.busyTitle': 'Tasks are still running',
    'dialog.busyBody':
      '{{sessions}}, {{tasks}}, and {{terminals}} are running. Restarting will interrupt them; reopening Hermit starts the service again.',
    'dialog.devQuitTitle': 'Tasks are still running',
    'dialog.devQuitBody':
      '{{sessions}}, {{tasks}}, and {{terminals}} are running. Quitting will stop them. To just leave the window, click the red button in the top-left corner.',
    'dialog.stopServiceTitle': 'Stop the local service?',
    'dialog.stopServiceBody': '{{sessions}}, {{tasks}}, and {{terminals}} are running.',
    'dialog.stopServiceUnknownBody':
      'Could not read current activity; sessions, tasks, or terminals may still be running.',
    'dialog.stopServiceDetail': 'Stopping will interrupt these tasks; reopening Hermit starts the service again.',
    'dialog.stopService': 'Stop Service',
    'dialog.restartService': 'Restart Server',
    'dialog.stopServiceFailed': "Couldn't stop the local service",
    'dialog.stopServiceFailedDetail': '{{error}}\n\nThe service may still be running. Log: {{log}}',
    'dialog.stopReasonBusy': 'Tasks are still running; the service was not stopped',
    'dialog.stopReasonIdentity': 'Could not verify the service process identity; no signal was sent',
    'dialog.stopReasonAuth': 'The local owner token did not match; the service was not stopped',
    'dialog.stopReasonTimeout': 'Timed out waiting for the service to exit',
    'dialog.stopReasonSignal': 'The service did not respond to the stop signal',
    'dialog.serviceStopped': 'The local service is stopped',
    'dialog.serviceStoppedDetail':
      'Sessions and tasks will not resume automatically. Click “Start Service” to start it again.',
    'dialog.startService': 'Start Service',
    'dialog.startFailedHint': 'Reopen Hermit to try again; if the problem persists, check the log: {{log}}',
    'dialog.addProject': 'Add Project',
    'dialog.add': 'Add',
    'dialog.devManaged': 'In development, pnpm dev manages the service',
    'dialog.devManagedDetail': 'Restart it in that terminal. Electron is only the window.',
    'dialog.restartFailed': "Couldn't start the local service",
    'dialog.upgradePendingTitle': 'A newer service is ready to switch',
    'dialog.upgradePendingBody':
      'It switches automatically once tasks finish; you can also choose “Switch to New Version Now” from the tray menu.',
    'dialog.switchNowTitle': 'Switch to the new service now?',
    'dialog.switchNowBody': '{{sessions}}, {{tasks}}, and {{terminals}} are running.',
    'dialog.switchNowUnknownBody':
      'Could not read current activity; sessions, tasks, or terminals may still be running.',
    'dialog.switchNowDetail':
      'Switching will interrupt these sessions, background tasks, and terminals; the service restarts on the new version and the old version is kept for rollback if it fails.',
    'dialog.switchNowLegacyDetail':
      'The old service does not support graceful drain checks; switching sends a stop signal directly and may lose an in-progress turn.',
    'dialog.switchNowTerminalsUnknown':
      'This service does not report terminals; could not confirm whether any terminal is running.',
    'dialog.switchNowNoRollback':
      'The previous runtime is unavailable, so the old service cannot be restored automatically if switching fails.',
    'dialog.switchNowButton': 'Interrupt and Switch',
    'dialog.upgradeRolledBackTitle': 'Switch failed; the previous service was restored',
    'dialog.upgradeRolledBackBody':
      'Could not start the new service: {{reason}}. The previous version was restored and is running again. Log: {{log}}',
    'dialog.upgradeRollbackFailedTitle': 'Switch failed and the previous service could not be restored',
    'dialog.upgradeRollbackFailedBody':
      'Could not start the new service: {{reason}}. Restoring the previous service also failed: {{rollbackReason}}.',
    'dialog.upgradeRollbackFailedDetail':
      'The previous runtime and its data are preserved. Click “Start Service” to retry, or check the log: {{log}}. After the service starts, the tray menu can retry switching or downgrading.',
    'dialog.downgradeTitle': 'Downgrade to this app version?',
    'dialog.downgradeBody': '{{sessions}}, {{tasks}}, and {{terminals}} are running.',
    'dialog.downgradeDetail':
      'The current service runs a newer version; downgrading stops it and uses this app’s version, restarting the service.',
    'dialog.downgradeButton': 'Downgrade to This Version',
    'dialog.upgradeReasonRuntimeCopyFailed': 'Could not prepare the new runtime (copy failed)',
    'dialog.upgradeReasonRuntimeIncomplete': 'The new runtime files are incomplete',
    'dialog.upgradeReasonBusyRace': 'Work started while switching',
    'dialog.upgradeReasonUserStopped': 'The service was stopped explicitly',
    'dialog.upgradeReasonIdentityChanged': 'The service process changed',
    'dialog.upgradeReasonLockBusy': 'Another window is switching the service',
    'dialog.upgradeReasonTokenMismatch': 'The local owner token did not match',
    'dialog.upgradeReasonLocalOwnerRequired': 'Only the local owner can stop the service',
    'dialog.upgradeReasonIdentityMismatch': 'Could not verify the service process identity',
    'dialog.upgradeReasonUnverifiable': 'Could not verify the service process identity',
    'dialog.upgradeReasonStopTimeout': 'Timed out waiting for the old service to exit',
    'dialog.upgradeReasonDrainTimeout': 'The old service timed out draining',
    'dialog.upgradeReasonSignalFailed': 'The old service did not respond to the stop signal',
    'dialog.upgradeReasonStopUnsupported': 'The old service does not support switch stops',
    'dialog.upgradeReasonSpawnFailed': 'Could not start the new service',
    'dialog.upgradeReasonExited': 'The new service exited immediately after starting',
    'dialog.upgradeReasonNotReady': 'The new service was not ready in time',
    'dialog.upgradeReasonWrongInstance': 'The process answering on the port is not the newly started service',
    'dialog.upgradeReasonRuntimeMismatch': 'The started service is not the target version',
    'dialog.upgradeReasonInstanceBusy': 'The port is still held by the old process',
    'dialog.upgradeReasonPortForeign': 'The port is in use by another program',
    'dialog.upgradeReasonPortHermit': 'The port is held by another Hermit instance',
    'dialog.upgradeReasonHealthInvalid': 'The new service reported invalid health',
    'dialog.upgradeReasonRollbackUnavailable':
      'The previous runtime is unavailable; automatic recovery is not possible',
    'dialog.upgradeReasonRollbackSpawnFailed': 'Could not restart the previous service',
    'dialog.upgradeReasonRollbackNotReady': 'The previous service was not ready in time',
    'dialog.upgradeReasonRollbackExited': 'The previous service exited immediately after starting',
    'dialog.upgradeReasonRollbackWrongInstance': 'The process answering on the port is not the previous service',
    'dialog.upgradeReasonRollbackRuntimeMismatch': 'The restored service is not the previous version',
    'dialog.upgradeReasonUnknown': 'Unknown error',
    'dialog.updateMockTitle': 'Simulated update',
    'dialog.updateMockDetail':
      'The dev shell never replaces itself. A release build would install v{{version}} here and restart only the app; running sessions and tasks continue.',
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
    'dialog.serviceEnableTitle': 'Start the local service at login and keep it running?',
    'dialog.serviceEnableBody':
      'When enabled, the local service starts automatically at login and restarts on failure; it keeps running after all windows are closed.',
    'dialog.serviceEnableDetail':
      'The currently running local service is not interrupted; system service management takes over on the next start or version switch.',
    'dialog.serviceEnableButton': 'Enable System Service',
    'dialog.serviceDisableTitle': 'Turn off system service management and stop the local service?',
    'dialog.serviceDisableBody': '{{sessions}}, {{tasks}}, and {{terminals}} are running.',
    'dialog.serviceDisableUnknownBody':
      'Could not read current activity; sessions, tasks, or terminals may still be running.',
    'dialog.serviceDisableDetail':
      'When disabled, the local service no longer starts at login or restarts automatically, and it stops immediately.',
    'dialog.serviceDisableDetachedDetail':
      'The running local service was not started by the system service; turning off management will not stop it.',
    'dialog.serviceDisableButton': 'Turn Off and Stop',
    'dialog.serviceInstalled': 'System service enabled',
    'dialog.serviceInstalledDetail':
      'The local service starts automatically at login and is now managed by the system service. Open Hermit or run hermit start in a terminal to start it now.',
    'dialog.serviceUninstalled': 'System service disabled and local service stopped',
    'dialog.serviceUninstalledDetail':
      'The local service will no longer start at login. Open Hermit or run hermit start to start it manually.',
    'dialog.serviceInstallFailedTitle': "Couldn't enable the system service",
    'dialog.serviceInstallFailedBody': '{{reason}}\n\nLog: {{log}}',
    'dialog.serviceUninstallFailedTitle': "Couldn't disable the system service",
    'dialog.serviceUninstallFailedBody': '{{reason}}\n\nLog: {{log}}',
    'dialog.serviceStartFailed':
      'The system service did not start the local service: {{reason}}. Check the service status (hermit service status) or the log: {{log}}',
    'dialog.serviceTargetIncompatible':
      'The current runtime cannot be managed by the system service (Node runtime only); the desktop app starts it directly instead.',
    'dialog.serviceUnavailable':
      'This system does not support or cannot access user-level service management: {{reason}}',
    'dialog.serviceBusyDetail':
      'Tasks are still running, so the local service was not stopped. Try again later or run hermit service uninstall --force in a terminal.',
    'dialog.serviceReasonAccessDenied': 'Permission to change the system service was denied (access_denied)',
    'dialog.serviceReasonNoSystemd': 'User-level systemd is not available on this system (no_systemd)',
    'dialog.serviceReasonNoLaunchd': 'launchd is not reachable on this system (no_launchd)',
    'dialog.serviceReasonNoSchtasks': 'Task Scheduler is not reachable on this system (no_schtasks)',
    'dialog.serviceReasonCommandFailed': 'The service management command failed (command_failed)',
    'dialog.serviceReasonWriteFailed': 'Could not write the service configuration file (write_failed)',
    'dialog.serviceReasonNotInstalled': 'The system service is not installed (not_installed)',
    'dialog.serviceReasonTimeout': 'Timed out waiting for the system service to respond (timeout)',
    'dialog.serviceReasonUnsupported': 'This platform does not support system service management (unsupported)',
    'dialog.serviceReasonUnknown': 'The system service operation failed ({{reason}})',
    'dialog.upgradeReasonServiceStartFailed': 'Could not start the new service through the system service',
    'dialog.upgradeReasonServiceTargetIncompatible': 'The system service cannot run this runtime version',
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
    'start.noUsableRuntime': 'The newly attempted server version failed to start and no previous runtime is available',
    'start.spawnFailed': 'Could not start the Hermit service',
    'start.gaveUp': 'The Hermit service did not become stable after restarting',
    'start.gaveUpService':
      'The system service did not bring the local service back after repeated attempts. Check the service status (hermit service status) and system logs.',
    'service.startFailed':
      'Could not start the local service through the system service: {{reason}}. Check the service status (hermit service status).',
    'service.targetIncompatible':
      'The current runtime cannot be managed by the system service (Node runtime only); start it from the desktop app instead.',
    'start.tokenMissing': 'The Hermit service did not create ~/.hermit-ai/token',
    'start.notReady': 'The Hermit service was not ready after {{seconds}}s. Check the log: {{log}}',
    'start.drainTimeout': 'The Hermit on port {{port}} is still shutting down. Try again shortly.',
    'start.unverifiable':
      'Could not verify the identity of the Hermit process pid={{pid}}; it was not stopped. Check it manually and try again.',
    'count.sessions.one': '1 session',
    'count.sessions.other': '{{count}} sessions',
    'count.tasks.one': '1 background task',
    'count.tasks.other': '{{count}} background tasks',
    'count.terminals.one': '1 terminal',
    'count.terminals.other': '{{count}} terminals',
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
    'tray.startService': '啟動服務',
    'tray.stopService': '停止本機服務…',
    'tray.stoppingService': '正在停止本機服務…',
    'tray.switchServerNow': '立即切換到新版本…',
    'tray.retrySwitchServer': '重試切換到新版本…',
    'tray.switchingServer': '正在切換本機服務…',
    'tray.downgradeToThisApp': '降級到此版本…',
    'tray.quit': '結束 Hermit',
    'tray.enableService': '開機時啟動並保持本機服務執行…',
    'tray.disableService': '關閉系統服務託管並停止本機服務…',
    'tray.enableServicePending': '正在處理系統服務…',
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
    'dialog.serverStopped': '本機服務連線已中斷',
    'dialog.serverRestartFailed':
      '連續 {{attempts}} 次自動恢復失敗：{{error}}\n\n執行中的工作可能已中斷。可在托盤選單選擇「重新啟動服務」再試，或查看日誌：{{log}}',
    'dialog.ok': '知道了',
    'dialog.cancel': '取消',
    'dialog.quit': '結束',
    'dialog.busyTitle': '還有執行中的工作',
    'dialog.busyBody':
      '{{sessions}}、{{tasks}}、{{terminals}}正在執行。重新啟動會中斷它們，重新開啟 Hermit 會再次啟動服務。',
    'dialog.devQuitTitle': '還有執行中的工作',
    'dialog.devQuitBody':
      '{{sessions}}、{{tasks}}、{{terminals}}正在執行。結束會停止它們。只想離開視窗，點左上角的紅點即可。',
    'dialog.stopServiceTitle': '停止本機服務？',
    'dialog.stopServiceBody': '{{sessions}}、{{tasks}}、{{terminals}}正在執行。',
    'dialog.stopServiceUnknownBody': '無法讀取目前的執行狀態，可能有工作階段、工作或終端正在執行。',
    'dialog.stopServiceDetail': '停止會中斷這些工作；重新開啟 Hermit 會再次啟動服務。',
    'dialog.stopService': '停止服務',
    'dialog.restartService': '重新啟動服務',
    'dialog.stopServiceFailed': '停止本機服務失敗',
    'dialog.stopServiceFailedDetail': '{{error}}\n\n服務可能仍在執行。日誌：{{log}}',
    'dialog.stopReasonBusy': '仍有工作在執行，未停止服務',
    'dialog.stopReasonIdentity': '無法核對服務程序身分，未傳送訊號',
    'dialog.stopReasonAuth': '本機權杖不符，未停止服務',
    'dialog.stopReasonTimeout': '等待服務結束逾時',
    'dialog.stopReasonSignal': '服務沒有回應停止訊號',
    'dialog.serviceStopped': '本機服務已停止',
    'dialog.serviceStoppedDetail': '停止本機服務後，工作階段與工作不會自動恢復。點擊「啟動服務」可重新啟動。',
    'dialog.startService': '啟動服務',
    'dialog.startFailedHint': '重新開啟 Hermit 可再試一次；如果問題持續，請查看日誌：{{log}}',
    'dialog.addProject': '新增專案',
    'dialog.add': '新增',
    'dialog.devManaged': '開發模式下服務由 pnpm dev 管理',
    'dialog.devManagedDetail': '請在那個終端機重新啟動，Electron 只是視窗。',
    'dialog.restartFailed': '無法啟動本機服務',
    'dialog.upgradePendingTitle': '有新版本的服務待切換',
    'dialog.upgradePendingBody': '工作結束後會自動切換；也可在托盤選單選擇「立即切換到新版本」。',
    'dialog.switchNowTitle': '立即切換到新版本服務？',
    'dialog.switchNowBody': '{{sessions}}、{{tasks}}、{{terminals}}正在執行。',
    'dialog.switchNowUnknownBody': '無法讀取目前的執行狀態，可能有工作階段、工作或終端正在執行。',
    'dialog.switchNowDetail':
      '切換會中斷這些工作階段、背景工作與終端；服務將以新版本重新啟動，舊版本保留用於失敗回滾。',
    'dialog.switchNowLegacyDetail': '舊版本服務不支援優雅排空檢查，切換會直接傳送停止訊號，可能遺失進行中的回合。',
    'dialog.switchNowTerminalsUnknown': '此服務不回報終端機數量，無法確認是否有終端機正在執行。',
    'dialog.switchNowNoRollback': '舊版本執行階段不可用，切換失敗時無法自動恢復舊服務。',
    'dialog.switchNowButton': '中斷並切換',
    'dialog.upgradeRolledBackTitle': '切換失敗，已恢復原服務',
    'dialog.upgradeRolledBackBody': '無法啟動新版本服務：{{reason}}。已恢復舊版本繼續執行，詳情見日誌：{{log}}',
    'dialog.upgradeRollbackFailedTitle': '切換失敗且無法恢復舊服務',
    'dialog.upgradeRollbackFailedBody': '無法啟動新版本服務：{{reason}}。自動恢復舊服務也失敗：{{rollbackReason}}。',
    'dialog.upgradeRollbackFailedDetail':
      '舊版本執行階段與資料已保留。可以點擊「啟動服務」重試，或查看日誌：{{log}}；服務啟動後，托盤選單可重試切換或降級。',
    'dialog.downgradeTitle': '降級到此應用版本？',
    'dialog.downgradeBody': '{{sessions}}、{{tasks}}、{{terminals}}正在執行。',
    'dialog.downgradeDetail': '目前服務由較新版本執行；切換會停止它並改用本應用版本，服務將重新啟動。',
    'dialog.downgradeButton': '降級到此版本',
    'dialog.upgradeReasonRuntimeCopyFailed': '無法準備新版本執行階段（複製失敗）',
    'dialog.upgradeReasonRuntimeIncomplete': '新版本執行階段檔案不完整',
    'dialog.upgradeReasonBusyRace': '切換時有工作開始執行',
    'dialog.upgradeReasonUserStopped': '服務已被明確停止',
    'dialog.upgradeReasonIdentityChanged': '服務程序已變化',
    'dialog.upgradeReasonLockBusy': '另一個視窗正在切換服務',
    'dialog.upgradeReasonTokenMismatch': '本機權杖不符',
    'dialog.upgradeReasonLocalOwnerRequired': '只有本機主人可以停止服務',
    'dialog.upgradeReasonIdentityMismatch': '無法核對服務程序身分',
    'dialog.upgradeReasonUnverifiable': '無法核對服務程序身分',
    'dialog.upgradeReasonStopTimeout': '等待舊服務結束逾時',
    'dialog.upgradeReasonDrainTimeout': '舊服務排空逾時',
    'dialog.upgradeReasonSignalFailed': '舊服務沒有回應停止訊號',
    'dialog.upgradeReasonStopUnsupported': '舊服務不支援切換停止',
    'dialog.upgradeReasonSpawnFailed': '無法啟動新版本服務',
    'dialog.upgradeReasonExited': '新版本服務啟動後立即結束',
    'dialog.upgradeReasonNotReady': '新版本服務沒有在時限內就緒',
    'dialog.upgradeReasonWrongInstance': '連接埠上回應的不是新啟動的服務',
    'dialog.upgradeReasonRuntimeMismatch': '新啟動的服務不是目標版本',
    'dialog.upgradeReasonInstanceBusy': '連接埠仍被舊程序占用',
    'dialog.upgradeReasonPortForeign': '連接埠被其他程式占用',
    'dialog.upgradeReasonPortHermit': '連接埠被其他 Hermit 執行個體占用',
    'dialog.upgradeReasonHealthInvalid': '新版本服務的健康檢查無效',
    'dialog.upgradeReasonRollbackUnavailable': '舊版本執行階段不可用，無法自動恢復',
    'dialog.upgradeReasonRollbackSpawnFailed': '無法重新啟動舊版本服務',
    'dialog.upgradeReasonRollbackNotReady': '舊版本服務沒有在時限內就緒',
    'dialog.upgradeReasonRollbackExited': '舊版本服務啟動後立即結束',
    'dialog.upgradeReasonRollbackWrongInstance': '連接埠上回應的不是舊版本服務',
    'dialog.upgradeReasonRollbackRuntimeMismatch': '恢復的服務不是舊版本',
    'dialog.upgradeReasonUnknown': '未知錯誤',
    'dialog.updateMockTitle': '模擬更新',
    'dialog.updateMockDetail':
      '開發模式不會替換應用；正式版會在這裡安裝 v{{version}} 並只重新啟動應用，執行中的工作階段與工作會繼續。',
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
    'dialog.serviceEnableTitle': '開機時啟動並保持本機服務執行？',
    'dialog.serviceEnableBody':
      '開啟後，登入系統時會自動啟動本機服務，服務崩潰時由系統自動重啟；關閉所有視窗後仍會繼續執行。',
    'dialog.serviceEnableDetail': '目前執行中的本機服務不會被中斷，下次啟動或切換版本後由系統服務託管。',
    'dialog.serviceEnableButton': '開啟系統服務',
    'dialog.serviceDisableTitle': '關閉系統服務託管並停止本機服務？',
    'dialog.serviceDisableBody': '{{sessions}}、{{tasks}}、{{terminals}}正在執行。',
    'dialog.serviceDisableUnknownBody': '無法讀取目前執行狀態，可能有工作階段、任務或終端正在執行。',
    'dialog.serviceDisableDetail': '關閉後，本機服務不會隨系統登入啟動，也不會自動重啟，並會立即停止。',
    'dialog.serviceDisableDetachedDetail': '目前本機服務不是由系統服務啟動的；關閉託管不會停止它。',
    'dialog.serviceDisableButton': '關閉並停止',
    'dialog.serviceInstalled': '系統服務已開啟',
    'dialog.serviceInstalledDetail':
      '登入時會自動啟動本機服務；現在可由系統服務託管執行。開啟 Hermit 或在終端執行 hermit start 可立即啟動。',
    'dialog.serviceUninstalled': '系統服務已關閉，本機服務已停止',
    'dialog.serviceUninstalledDetail': '登入時不會再自動啟動本機服務。開啟 Hermit 或執行 hermit start 可手動啟動。',
    'dialog.serviceInstallFailedTitle': '無法開啟系統服務',
    'dialog.serviceInstallFailedBody': '{{reason}}\n\n日誌：{{log}}',
    'dialog.serviceUninstallFailedTitle': '無法關閉系統服務',
    'dialog.serviceUninstallFailedBody': '{{reason}}\n\n日誌：{{log}}',
    'dialog.serviceStartFailed':
      '系統服務沒有啟動本機服務：{{reason}}。請檢查系統服務狀態（hermit service status）或日誌：{{log}}',
    'dialog.serviceTargetIncompatible':
      '目前執行階段版本無法由系統服務託管（僅支援 Node 執行階段）；已改用桌面應用直接啟動。',
    'dialog.serviceUnavailable': '目前系統不支援或無法存取使用者層級服務管理：{{reason}}',
    'dialog.serviceBusyDetail':
      '仍有任務在執行，未停止本機服務。請稍後重試，或在終端執行 hermit service uninstall --force。',
    'dialog.serviceReasonAccessDenied': '沒有權限修改系統服務（access_denied）',
    'dialog.serviceReasonNoSystemd': '目前系統沒有可用的使用者層級 systemd（no_systemd）',
    'dialog.serviceReasonNoLaunchd': '目前系統無法存取 launchd（no_launchd）',
    'dialog.serviceReasonNoSchtasks': '目前系統無法存取工作排程器（no_schtasks）',
    'dialog.serviceReasonCommandFailed': '服務管理命令執行失敗（command_failed）',
    'dialog.serviceReasonWriteFailed': '無法寫入服務設定檔（write_failed）',
    'dialog.serviceReasonNotInstalled': '系統服務尚未安裝（not_installed）',
    'dialog.serviceReasonTimeout': '等待系統服務回應逾時（timeout）',
    'dialog.serviceReasonUnsupported': '目前平台不支援系統服務託管（unsupported）',
    'dialog.serviceReasonUnknown': '系統服務操作失敗（{{reason}}）',
    'dialog.upgradeReasonServiceStartFailed': '無法透過系統服務啟動新版本服務',
    'dialog.upgradeReasonServiceTargetIncompatible': '系統服務無法執行目前執行階段版本',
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
    'start.noUsableRuntime': '上次嘗試的新版本服務啟動失敗，舊版本執行階段也不可用',
    'start.spawnFailed': '無法啟動 Hermit 服務',
    'start.gaveUp': 'Hermit 服務重新啟動後仍未穩定執行',
    'start.gaveUpService':
      '系統服務多次嘗試後仍未能恢復本機服務。請檢查系統服務狀態（hermit service status）與系統日誌。',
    'service.startFailed': '無法透過系統服務啟動本機服務：{{reason}}，請檢查系統服務狀態（hermit service status）',
    'service.targetIncompatible': '目前執行階段無法由系統服務託管（僅支援 Node 執行階段），請改用桌面應用啟動',
    'start.tokenMissing': 'Hermit 服務啟動後仍未產生 ~/.hermit-ai/token',
    'start.notReady': 'Hermit 服務在 {{seconds}}s 內沒有就緒。請查看日誌：{{log}}',
    'start.drainTimeout': '連接埠 {{port}} 上的 Hermit 正在關閉，等待逾時。請稍後再試。',
    'start.unverifiable': '無法核對 pid={{pid}} 的 Hermit 程序身分，未終止它。請手動檢查後重試。',
    'count.sessions.one': '{{count}} 個工作階段',
    'count.sessions.other': '{{count}} 個工作階段',
    'count.tasks.one': '{{count}} 個背景工作',
    'count.tasks.other': '{{count}} 個背景工作',
    'count.terminals.one': '{{count}} 個終端機',
    'count.terminals.other': '{{count}} 個終端機',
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
export function countText(key: 'sessions' | 'tasks' | 'terminals', count: number): string {
  return tr(`count.${key}.${count === 1 ? 'one' : 'other'}`, { count });
}

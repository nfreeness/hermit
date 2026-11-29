import { t } from '@lingui/core/macro';
import type { DesktopUpdateErrorCode, DesktopUpdateState } from '../desktop';

/**
 * Renderer copy for the shell's update presentation. Main sends stable codes;
 * the page owns the language, like server errors.
 */
export function updateErrorText(code: DesktopUpdateErrorCode | undefined): string {
  switch (code) {
    case 'offline':
      return t`无法连接更新服务器，请检查网络。`;
    case 'manifest_invalid':
      return t`更新信息无效，请稍后重试。`;
    case 'download_failed':
      return t`下载更新失败，请重试。`;
    case 'checksum':
      return t`更新文件校验失败，请重试。`;
    case 'disk_full':
      return t`磁盘空间不足，无法下载更新。`;
    case 'permission':
      return t`没有权限写入应用目录。`;
    case 'install_failed':
      return t`安装更新失败，请重试。`;
    case 'not_in_applications':
      return t`请先把 Hermit 移到“应用程序”文件夹。`;
    default:
      return t`检查更新失败，请稍后重试。`;
  }
}

/** The rail tooltip: one line that says what the next click will do. */
export function updateRailLabel(state: DesktopUpdateState): string {
  switch (state.phase) {
    case 'available':
      return t`发现新版本 v${state.version ?? ''}`;
    case 'downloading':
      return t`正在下载更新 ${state.percent ?? 0}%`;
    case 'verifying':
      return t`正在校验更新文件…`;
    case 'installing':
      return t`正在重启以完成更新…`;
    case 'ready':
      return t`重启以完成更新`;
    case 'error':
      return state.failedOperation === 'install' ? t`安装更新失败，点击重试` : t`更新失败，点击重试`;
    default:
      return t`更新`;
  }
}

/** The About row's secondary line. */
export function updateDescription(state: DesktopUpdateState | null, supported: boolean): string {
  if (!supported) return t`当前构建不参与自动更新。`;
  if (!state) return t`检查是否有新版本。`;
  switch (state.phase) {
    case 'idle':
      return t`检查是否有新版本。`;
    case 'checking':
      return t`正在检查更新…`;
    case 'available':
      return t`发现新版本 v${state.version ?? ''}。`;
    case 'downloading':
      return t`正在下载更新… ${state.percent ?? 0}%`;
    case 'verifying':
      return t`正在校验更新文件…`;
    case 'installing':
      return t`正在重启以完成更新…`;
    case 'ready':
      return t`v${state.version ?? ''} 已下载，重启后生效。`;
    case 'error':
      return updateErrorText(state.error);
    default:
      return t`检查是否有新版本。`;
  }
}

/** The About row's button label; disabled phases keep the same width. */
export function updateActionLabel(state: DesktopUpdateState | null): string {
  if (!state) return t`检查更新`;
  switch (state.phase) {
    case 'available':
      return t`下载更新`;
    case 'downloading':
      return t`下载中…`;
    case 'verifying':
      return t`校验中…`;
    case 'installing':
      return t`正在重启…`;
    case 'ready':
      return t`重启并更新`;
    case 'error':
      if (state.failedOperation === 'download') return t`重试下载`;
      if (state.failedOperation === 'install') return t`重试安装`;
      return t`重试`;
    case 'checking':
      return t`检查中…`;
    default:
      return t`检查更新`;
  }
}

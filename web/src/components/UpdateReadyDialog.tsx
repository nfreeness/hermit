import { ConfirmDialog } from './ConfirmDialog';
import { runDesktopUpdateAction, useDesktopUpdate } from '../state/desktopUpdate';
import { closeUpdateReadyPrompt, useUpdateReadyPrompt } from '../state/updatePrompt';
import { t } from '@lingui/core/macro';

/**
 * The install decision after a package finished downloading.
 *
 * It replaces the 12-second toast that used to announce `ready`: the download
 * already expressed intent to update, so the only remaining question is when
 * to restart. The text names the consequence — running sessions and tasks are
 * terminated — because main no longer asks a second time when installing.
 */
export function UpdateReadyDialog() {
  const open = useUpdateReadyPrompt();
  const { state } = useDesktopUpdate();
  if (!open || state?.phase !== 'ready') return null;

  const version = state.version ?? '';
  return (
    <ConfirmDialog
      open
      title={t`v${version} 已下载`}
      message={t`重启以完成更新。正在运行的会话和任务会被终止。`}
      confirmLabel={t`重启并更新`}
      cancelLabel={t`稍后`}
      onConfirm={() => {
        closeUpdateReadyPrompt();
        void runDesktopUpdateAction('install');
      }}
      onClose={closeUpdateReadyPrompt}
    />
  );
}

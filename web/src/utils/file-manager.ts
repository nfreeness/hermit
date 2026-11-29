import { t } from '@lingui/core/macro';

/**
 * Words for the host's file manager, chosen from the platform of the machine
 * running Hermit. Only the desktop shell renders these actions; a browser has
 * no promise that the host's file manager is in front of the reader.
 *
 * `open` is for a folder that the file manager opens itself; `reveal` is for
 * a file that is selected inside its parent folder.
 */
export type FileManagerAction = 'open' | 'reveal';

export function fileManagerActionLabel(platform: string | null, action: FileManagerAction): string {
  if (action === 'open') {
    if (platform === 'darwin') return t`在 Finder 中打开`;
    if (platform === 'win32') return t`在文件资源管理器中打开`;
    return t`在文件管理器中打开`;
  }
  if (platform === 'darwin') return t`在 Finder 中显示`;
  if (platform === 'win32') return t`在文件资源管理器中显示`;
  return t`在文件管理器中显示`;
}

/** Toast after a file link was revealed instead of opened. */
export function fileManagerRevealedToast(platform: string | null): string {
  if (platform === 'darwin') return t`已在 Finder 中显示`;
  if (platform === 'win32') return t`已在文件资源管理器中显示`;
  return t`已在文件管理器中显示`;
}

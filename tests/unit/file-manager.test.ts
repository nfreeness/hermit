import assert from 'node:assert/strict';
import test from 'node:test';
import { fileManagerActionLabel, fileManagerRevealedToast } from '../../web/src/utils/file-manager.ts';

test('the folder action names the file manager of the host platform', () => {
  assert.equal(fileManagerActionLabel('darwin', 'open'), '在 Finder 中打开');
  assert.equal(fileManagerActionLabel('win32', 'open'), '在文件资源管理器中打开');
  assert.equal(fileManagerActionLabel('linux', 'open'), '在文件管理器中打开');
});

test('the file action says the file is selected, not opened', () => {
  assert.equal(fileManagerActionLabel('darwin', 'reveal'), '在 Finder 中显示');
  assert.equal(fileManagerActionLabel('win32', 'reveal'), '在文件资源管理器中显示');
  assert.equal(fileManagerActionLabel('linux', 'reveal'), '在文件管理器中显示');
});

test('a null platform falls back to the generic file-manager wording', () => {
  // Older shells without a preload bridge report no platform; the label must
  // still be a complete sentence.
  assert.equal(fileManagerActionLabel(null, 'open'), '在文件管理器中打开');
  assert.equal(fileManagerActionLabel(null, 'reveal'), '在文件管理器中显示');
  assert.equal(fileManagerRevealedToast(null), '已在文件管理器中显示');
});

test('the reveal toast names the platform file manager', () => {
  assert.equal(fileManagerRevealedToast('darwin'), '已在 Finder 中显示');
  assert.equal(fileManagerRevealedToast('win32'), '已在文件资源管理器中显示');
  assert.equal(fileManagerRevealedToast('linux'), '已在文件管理器中显示');
});

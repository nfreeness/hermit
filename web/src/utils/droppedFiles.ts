/**
 * Files and folders dropped into the composer from the OS.
 *
 * A file dropped from Finder/Explorer is the same reference the `@` panel
 * inserts, provided the shell can name its absolute path. A plain browser
 * cannot: it only knows the name. Folders dropped there are refused rather
 * than half-inserted. Images keep their existing upload path.
 */

import type { FileMentionKind } from '@hermit/protocol/file-mention';

/** Paths the mention grammar cannot carry. */
const UNSUPPORTED_PATH = /[\u0000-\u001f\u007f-\u009f"]/u;

interface DroppedReference {
  path: string;
  kind: FileMentionKind;
}

interface ClassifiedDrop {
  images: File[];
  references: DroppedReference[];
  /** A folder arrived without a path; a browser cannot resolve it. */
  folderWithoutPath: boolean;
  /** A path contained characters the mention grammar cannot quote. */
  unsupportedPath: boolean;
}

export interface DropItem {
  kind: string;
  webkitGetAsEntry?: (() => { isDirectory?: boolean } | null) | null;
}

/**
 * Which dropped files are folders.
 *
 * The `File` a folder yields looks like an empty file, so only the entry API
 * can tell them apart. Items and files are positionally aligned.
 * @param items - the drop's `DataTransferItemList`.
 * @param files - the same drop's `DataTransfer.files`.
 * @returns the files the browser reported as directories.
 */
export function directoriesIn(items: Iterable<DropItem>, files: readonly File[]): ReadonlySet<File> {
  const directories = new Set<File>();
  let index = 0;
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = files[index];
    index += 1;
    if (!file || typeof item.webkitGetAsEntry !== 'function') continue;
    try {
      if (item.webkitGetAsEntry()?.isDirectory === true) directories.add(file);
    } catch {
      // An entry that cannot be read is treated as a plain file.
    }
  }
  return directories;
}

/**
 * Split a drop into uploads and references without touching the editor.
 * @param files - the dropped files.
 * @param directories - members of `files` the browser reported as folders.
 * @param pathFor - the shell's absolute path lookup; empty without the bridge.
 * @returns the batch, flagged when any member cannot become a reference.
 */
export function classifyDroppedFiles(
  files: readonly File[],
  directories: ReadonlySet<File>,
  pathFor: (file: File) => string,
): ClassifiedDrop {
  const images: File[] = [];
  const references: DroppedReference[] = [];
  let folderWithoutPath = false;
  let unsupportedPath = false;

  const add = (path: string, kind: FileMentionKind) => {
    if (!path || UNSUPPORTED_PATH.test(path)) {
      unsupportedPath = true;
      return;
    }
    references.push({ path, kind });
  };

  for (const file of files) {
    const path = pathFor(file);
    if (directories.has(file)) {
      if (!path) folderWithoutPath = true;
      else add(path, 'dir');
      continue;
    }
    if (file.type.startsWith('image/')) {
      images.push(file);
      continue;
    }
    // Without a shell path a browser only knows the name; the CLI resolves it
    // against the session directory exactly as before.
    add(path || file.webkitRelativePath || file.name, 'file');
  }

  return { images, references, folderWithoutPath, unsupportedPath };
}

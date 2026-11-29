/** Inline, atomic file/folder mention inside the Lexical composer. */

import type { ReactNode } from 'react';
import { DecoratorNode, type LexicalNode, type NodeKey, type SerializedLexicalNode, type Spread } from 'lexical';
import { FileIcon, FolderIcon } from '../Icons';

export type FileChipKind = 'file' | 'dir';

export type SerializedFileChipNode = Spread<{ path: string; kind: FileChipKind }, SerializedLexicalNode>;

/** The wire text the CLI reads: a directory keeps its trailing slash. */
export function fileMentionToken(path: string, kind: FileChipKind): string {
  const target = kind === 'dir' ? `${path}/` : path;
  return /\s/u.test(target) ? `@"${target}"` : `@${target}`;
}

/** The inline label: the name only, a directory with its trailing slash. */
function fileChipLabel(path: string, kind: FileChipKind): string {
  const name = path.split('/').filter(Boolean).pop() ?? path;
  return kind === 'dir' ? `${name}/` : name;
}

/**
 * A completed `@` file or folder mention, shown as one atomic reference.
 *
 * The wire text stays the plain `@path` the CLI already understands, so a
 * mention needs no protocol of its own; only the DOM swaps the typed path for
 * an icon plus the name, the way the mention panel listed it. `contenteditable`
 * is off so the label cannot be edited in place, and backspace removes the
 * whole reference.
 */
export class FileChipNode extends DecoratorNode<ReactNode> {
  __path: string;
  __kind: FileChipKind;

  static getType(): string {
    return 'file-chip';
  }

  static clone(node: FileChipNode): FileChipNode {
    return new FileChipNode(node.__path, node.__kind, node.__key);
  }

  static importJSON(json: SerializedFileChipNode): FileChipNode {
    return $createFileChipNode(json.path, json.kind);
  }

  constructor(path: string, kind: FileChipKind, key?: NodeKey) {
    super(key);
    this.__path = path;
    this.__kind = kind;
  }

  exportJSON(): SerializedFileChipNode {
    return { type: 'file-chip', version: 1, path: this.__path, kind: this.__kind };
  }

  createDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'ref composer-file-ref';
    element.contentEditable = 'false';
    element.title = this.__path;
    return element;
  }

  updateDOM(previous: FileChipNode, dom: HTMLElement): boolean {
    if (previous.__path !== this.__path) dom.title = this.__path;
    return false;
  }

  /** React owns the visual content; the wrapper above stays Lexical's DOM. */
  decorate(): ReactNode {
    const Icon = this.__kind === 'dir' ? FolderIcon : FileIcon;
    return (
      <>
        <Icon className="ref-icon" aria-hidden="true" />
        <span className="ref-label">{fileChipLabel(this.__path, this.__kind)}</span>
      </>
    );
  }

  isInline(): boolean {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  /** The wire form is what text operations and copy serialize. */
  getTextContent(): string {
    return fileMentionToken(this.__path, this.__kind);
  }

  getToken(): string {
    return fileMentionToken(this.__path, this.__kind);
  }
}

/** Create one file chip node. */
export function $createFileChipNode(path: string, kind: FileChipKind): FileChipNode {
  return new FileChipNode(path, kind);
}

/** Narrow a node to a file chip. */
export function $isFileChipNode(node: LexicalNode | null | undefined): node is FileChipNode {
  return node instanceof FileChipNode;
}

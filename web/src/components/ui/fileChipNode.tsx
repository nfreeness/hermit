/** Inline, atomic file/folder mention inside the Lexical composer. */

import type { ReactNode } from 'react';
import { DecoratorNode, type LexicalNode, type NodeKey, type SerializedLexicalNode, type Spread } from 'lexical';
import { fileMentionLabel, formatFileMention, type FileMentionKind } from '@hermit/protocol/file-mention';
import { FileIcon, FolderIcon } from '../Icons';
import { Tip } from './Tooltip';

export type FileChipKind = FileMentionKind;

type SerializedFileChipNode = Spread<{ path: string; kind: FileChipKind }, SerializedLexicalNode>;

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
    return element;
  }

  updateDOM(): boolean {
    return false;
  }

  /** React owns the visual content; the wrapper above stays Lexical's DOM. */
  decorate(): ReactNode {
    const Icon = this.__kind === 'dir' ? FolderIcon : FileIcon;
    return (
      <>
        <Icon className="ref-icon" aria-hidden="true" />
        <Tip text={this.__path} side="top" wide>
          <span className="ref-label">{fileMentionLabel(this.__path, this.__kind)}</span>
        </Tip>
      </>
    );
  }

  isInline(): boolean {
    return true;
  }

  /**
   * A chip is a text atom, not a selectable node: Lexical turns a
   * keyboard-selected decorator into a node selection, and the next arrow key
   * then jumps to the start of the preceding text instead of its end. Keeping
   * the caret in text keeps left/right navigation ordinary.
   */
  isKeyboardSelectable(): boolean {
    return false;
  }

  /** The wire form is what text operations and copy serialize. */
  getTextContent(): string {
    return formatFileMention(this.__path, this.__kind);
  }

  getToken(): string {
    return formatFileMention(this.__path, this.__kind);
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

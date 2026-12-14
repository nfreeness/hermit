/** Inline, atomic command token inside the Lexical composer. */

import type { ReactNode } from 'react';
import { DecoratorNode, type LexicalNode, type NodeKey, type SerializedLexicalNode, type Spread } from 'lexical';
import { CommandTokenBody } from './CommandReference';

type SerializedCommandChipNode = Spread<{ token: string; description?: string }, SerializedLexicalNode>;

/**
 * A `/command` the runtime's catalog knows, shown as one atomic token.
 *
 * The wire text stays the plain `/name` the runtime already understands; only
 * the DOM turns it blue and gives it the catalog description on hover. The
 * token cannot be edited in place, and backspace removes the whole command
 * instead of one letter at a time.
 */
export class CommandChipNode extends DecoratorNode<ReactNode> {
  __token: string;
  __description?: string;

  static getType(): string {
    return 'command-chip';
  }

  static clone(node: CommandChipNode): CommandChipNode {
    return new CommandChipNode(node.__token, node.__description, node.__key);
  }

  static importJSON(json: SerializedCommandChipNode): CommandChipNode {
    return $createCommandChipNode(json.token, json.description);
  }

  constructor(token: string, description?: string, key?: NodeKey) {
    super(key);
    this.__token = token;
    this.__description = description;
  }

  exportJSON(): SerializedCommandChipNode {
    return {
      type: 'command-chip',
      version: 1,
      token: this.__token,
      ...(this.__description ? { description: this.__description } : {}),
    };
  }

  createDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'ref composer-command-ref';
    element.contentEditable = 'false';
    element.dataset.command = this.__token.replace(/^\/+/, '');
    return element;
  }

  updateDOM(previous: CommandChipNode, dom: HTMLElement): boolean {
    if (previous.__token !== this.__token) dom.dataset.command = this.__token.replace(/^\/+/, '');
    return false;
  }

  /** React owns the visual content; the wrapper above stays Lexical's DOM. */
  decorate(): ReactNode {
    return <CommandTokenBody token={this.__token} description={this.__description} />;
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
    return this.__token;
  }

  getToken(): string {
    return this.__token;
  }

  getDescription(): string | undefined {
    return this.__description;
  }
}

/** Create one command token node. */
export function $createCommandChipNode(token: string, description?: string): CommandChipNode {
  return new CommandChipNode(token, description);
}

/** Narrow a node to a command token. */
export function $isCommandChipNode(node: LexicalNode | null | undefined): node is CommandChipNode {
  return node instanceof CommandChipNode;
}

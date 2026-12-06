/** Inline, atomic session-reference node inside the Lexical composer. */

import type { ReactNode } from 'react';
import { DecoratorNode, type LexicalNode, type NodeKey, type SerializedLexicalNode, type Spread } from 'lexical';
import { SessionReferenceBody } from './SessionReference';

type SerializedSessionChipNode = Spread<{ token: string; label: string; sessionId: string }, SerializedLexicalNode>;

/**
 * A canonical session mention rendered as one atomic reference.
 *
 * The model keeps the wire token; the DOM only shows the session icon and the
 * captured title, the same look a sent bubble uses. The node is inline so the
 * composer's text flow, selection and backspace behave like the surrounding
 * text, and `contenteditable=false` keeps its title from being edited in place.
 */
export class SessionChipNode extends DecoratorNode<ReactNode> {
  __token: string;
  __label: string;
  __sessionId: string;

  static getType(): string {
    return 'session-chip';
  }

  static clone(node: SessionChipNode): SessionChipNode {
    return new SessionChipNode(node.__token, node.__label, node.__sessionId, node.__key);
  }

  static importJSON(json: SerializedSessionChipNode): SessionChipNode {
    return $createSessionChipNode(json.token, json.label, json.sessionId);
  }

  constructor(token: string, label: string, sessionId: string, key?: NodeKey) {
    super(key);
    this.__token = token;
    this.__label = label;
    this.__sessionId = sessionId;
  }

  exportJSON(): SerializedSessionChipNode {
    return {
      type: 'session-chip',
      version: 1,
      token: this.__token,
      label: this.__label,
      sessionId: this.__sessionId,
    };
  }

  createDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'ref composer-session-ref';
    element.contentEditable = 'false';
    element.dataset.sessionId = this.__sessionId;
    return element;
  }

  updateDOM(previous: SessionChipNode, dom: HTMLElement): boolean {
    if (previous.__sessionId !== this.__sessionId) dom.dataset.sessionId = this.__sessionId;
    return false;
  }

  /** React owns the visual content; the wrapper above stays Lexical's DOM. */
  decorate(): ReactNode {
    return <SessionReferenceBody label={this.__label} />;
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

  getLabel(): string {
    return this.__label;
  }

  getSessionId(): string {
    return this.__sessionId;
  }
}

/** Create one session chip node. */
export function $createSessionChipNode(token: string, label: string, sessionId: string): SessionChipNode {
  return new SessionChipNode(token, label, sessionId);
}

/** Narrow a node to a session chip. */
export function $isSessionChipNode(node: LexicalNode | null | undefined): node is SessionChipNode {
  return node instanceof SessionChipNode;
}

/**
 * The composer's text surface: a plain Lexical editor that renders canonical
 * session mentions as atomic inline chips.
 *
 * `value` stays the wire text (`@[label](hermit-session:…)`), so drafts,
 * sending and the transcript all see one representation. The DOM shows the
 * captured label; typing, IME, selection and undo stay Lexical's job.
 */

import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, type ReactElement } from 'react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import {
  $addUpdateTag,
  $createLineBreakNode,
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  COMPOSITION_END_COMMAND,
  COMPOSITION_START_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  $getEditor,
  type LexicalNode,
  type ParagraphNode,
  type PointType,
} from 'lexical';
import {
  formatSessionReferenceMention,
  sessionReferenceSegments,
  type SessionReference,
} from '@hermit/protocol/session-reference';
import { activeMentionQuery } from '../../utils/mention';
import { formatFileMention } from '@hermit/protocol/file-mention';
import { leadingCommand } from '../../utils/commandTokens';
import type { SlashEntry } from '../../utils/slashCommands';
import { $createCommandChipNode, $isCommandChipNode, CommandChipNode } from './commandChipNode';
import { $createFileChipNode, $isFileChipNode, FileChipNode, type FileChipKind } from './fileChipNode';
import { $createSessionChipNode, $isSessionChipNode, SessionChipNode } from './sessionChipNode';

/** Imperative actions the composer bar needs from the surface. */
export interface ComposerEditorHandle {
  /** Focus without moving the caret. */
  focus: () => void;
  /** Focus and put the caret at the end of a just-written draft. */
  focusEnd: () => void;
  /** Insert plain text at the caret, or at the end when nothing is selected. */
  insertText: (text: string) => void;
  /** Replace the active `@query` with a file chip and one trailing space. */
  insertFile: (file: { path: string; kind: FileChipKind }) => void;
  /** Replace the active `@query` with the same `@folder/`, browsing inside it. */
  drillMention: (path: string) => void;
  /** Replace the active `@query` with a bare `@` (back to the picker root). */
  resetMention: () => void;
  /** Replace the active `@query` with a session chip and one trailing space. */
  insertSession: (reference: SessionReference) => void;
  /** Insert an `@` trigger at the caret, separated from a preceding word. */
  insertMentionTrigger: () => void;
  /**
   * Replace the whole draft with one command token plus the text after it.
   * Used when a command is picked from the palette or written by a control.
   */
  replaceCommand: (name: string, rest: string, description?: string) => void;
  /**
   * Replace an empty editor with `/` so the command palette opens.
   * Returns false when the editor already holds content.
   */
  insertCommandTrigger: () => boolean;
  /** Close the `@` panel until the query changes. */
  dismissMention: () => void;
  /** Close the `@` panel for now; focus and edits may reopen it. */
  closeMention: () => void;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  /**
   * Bumped when the page fills the editor. Typing keeps the page's `value`
   * stale, so this counter is what makes an external fill authoritative even
   * when it happens to equal the last string the page held.
   */
  textRequest?: number;
  /** The active `@query`, or null when the caret is outside one. */
  onMention: (mention: { query: string } | null) => void;
  /** Return true when the pasted images were accepted. */
  onPasteImages: (files: File[]) => boolean;
  ariaLabel: string;
  /** Shown while the editor is empty; the card owns its typography. */
  placeholder?: ReactElement | null;
  disabled?: boolean;
  focusRequest?: number;
  /**
   * The runtime's commands and skills. A leading `/name` listed here is one
   * atomic token; anything else stays editable text.
   */
  commandCatalog?: readonly SlashEntry[];
}

interface MentionPoint {
  query: string;
  nodeKey: string;
  offset: number;
}

/** Serialize the editor back to the wire text the rest of the app uses. */
function $serialize(): string {
  const blocks = $getRoot().getChildren();
  return blocks.map((block) => serializeNode(block)).join('\n');
}

function serializeNode(node: LexicalNode): string {
  if ($isSessionChipNode(node) || $isFileChipNode(node) || $isCommandChipNode(node)) return node.getToken();
  if ($isTextNode(node)) return node.getTextContent();
  if (node.getType() === 'linebreak') return '\n';
  if ($isElementNode(node))
    return node
      .getChildren()
      .map((child) => serializeNode(child))
      .join('');
  return '';
}

/** Append prompt text to a paragraph, keeping session chips and line breaks. */
function $appendPromptText(paragraph: ParagraphNode, text: string): void {
  for (const segment of sessionReferenceSegments(text)) {
    if (segment.kind === 'reference') {
      paragraph.append($createSessionChipNode(segment.raw, segment.label, segment.sessionId));
      continue;
    }
    const lines = segment.text.split('\n');
    lines.forEach((line, index) => {
      if (index > 0) paragraph.append($createLineBreakNode());
      if (line) paragraph.append($createTextNode(line));
    });
  }
}

/** Replace the whole editor with the wire text (draft switches, page fills). */
function $replaceAll(value: string, commandCatalog: readonly SlashEntry[] = []): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  // Only a name in the runtime's catalog is a command; the same leading
  // `/name` that is not listed stays prose.
  const command = commandCatalog.length > 0 ? leadingCommand(value, commandCatalog) : null;
  if (command) {
    $appendPromptText(paragraph, value.slice(0, command.start));
    paragraph.append($createCommandChipNode(command.token, command.description));
    $appendPromptText(paragraph, value.slice(command.end));
  } else {
    $appendPromptText(paragraph, value);
  }
  root.append(paragraph);
  root.selectEnd();
  // A value handed in from outside (first mount, session switch, a prompt the
  // page filled) must not take the caret. Lexical focuses the root when it
  // applies a selection for an unfocused editor, and on a touch device that
  // raises the software keyboard over the page the reader just opened. The
  // internal selection is still set, so a later focus lands at the end.
  const rootElement = $getEditor().getRootElement();
  if (!rootElement?.contains(document.activeElement)) {
    $addUpdateTag(SKIP_DOM_SELECTION_TAG);
  }
}

/** Replace the whole editor with one command token plus the text after it. */
function $replaceAllWithCommand(name: string, rest: string, description?: string): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  paragraph.append($createCommandChipNode(`/${name.replace(/^\/+/, '')}`, description));
  $appendPromptText(paragraph, rest);
  root.append(paragraph);
  root.selectEnd();
}

/** A selection point's character offset in the whole draft. */
function $pointOffset(point: PointType): number {
  const node = point.getNode();
  let total = point.offset;
  if (point.type === 'element' && $isElementNode(node)) {
    total = 0;
    for (let i = 0; i < point.offset; i += 1) total += node.getChildAtIndex(i)?.getTextContentSize() ?? 0;
  }
  let current: LexicalNode | null = node;
  while (current && current !== $getRoot()) {
    let previous = current.getPreviousSibling();
    while (previous) {
      total += previous.getTextContentSize();
      previous = previous.getPreviousSibling();
    }
    current = current.getParent();
  }
  return total;
}

function $captureSelectionOffsets(): { anchor: number; focus: number } | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return null;
  return { anchor: $pointOffset(selection.anchor), focus: $pointOffset(selection.focus) };
}

/** The node/offset a character offset lands on in the rebuilt draft. */
function $pointAtOffset(offset: number): { key: string; offset: number; type: 'text' | 'element' } | null {
  const root = $getRoot();
  let remaining = offset;
  for (const block of root.getChildren()) {
    const blockSize = block.getTextContentSize();
    if (remaining > blockSize) {
      remaining -= blockSize;
      continue;
    }
    if ($isTextNode(block)) return { key: block.getKey(), offset: remaining, type: 'text' };
    if (!$isElementNode(block)) continue;
    const children = block.getChildren();
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      const size = child.getTextContentSize();
      if ($isTextNode(child)) {
        if (remaining <= size) return { key: child.getKey(), offset: remaining, type: 'text' };
        remaining -= size;
        continue;
      }
      if (remaining === 0) {
        const previous = children[index - 1];
        if (previous && $isTextNode(previous)) {
          return { key: previous.getKey(), offset: previous.getTextContentSize(), type: 'text' };
        }
        return { key: block.getKey(), offset: index, type: 'element' };
      }
      if (remaining <= size) {
        // An atomic chip has no editable inside; the caret sits next to it.
        const next = children[index + 1];
        if (next && $isTextNode(next)) return { key: next.getKey(), offset: 0, type: 'text' };
        return { key: block.getKey(), offset: index + 1, type: 'element' };
      }
      remaining -= size;
    }
    const last = children[children.length - 1];
    if (last && $isTextNode(last)) return { key: last.getKey(), offset: last.getTextContentSize(), type: 'text' };
    return { key: block.getKey(), offset: children.length, type: 'element' };
  }
  return null;
}

function $restoreSelectionOffsets(anchor: number, focus: number): void {
  const anchorPoint = $pointAtOffset(anchor);
  const focusPoint = $pointAtOffset(focus);
  if (!anchorPoint || !focusPoint) return;
  const range = $createRangeSelection();
  range.anchor.set(anchorPoint.key, anchorPoint.offset, anchorPoint.type);
  range.focus.set(focusPoint.key, focusPoint.offset, focusPoint.type);
  $setSelection(range);
}

/** The active mention at the caret, read from Lexical's current selection. */
function $readMention(): MentionPoint | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  const anchor = selection.anchor;
  if (anchor.type !== 'text') return null;
  const node = anchor.getNode();
  if (!$isTextNode(node)) return null;
  const before = node.getTextContent().slice(0, anchor.offset);
  const active = activeMentionQuery(before);
  if (!active) return null;
  return { query: active.query, nodeKey: node.getKey(), offset: active.start };
}

/**
 * The command the caret just finished typing, at the very start of the draft.
 * The space that follows it is what turns the name into one token.
 */
function $commandBeforeCaret(commandCatalog: readonly SlashEntry[]) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  const anchor = selection.anchor;
  if (anchor.type !== 'text') return null;
  const node = anchor.getNode();
  if (!$isTextNode(node)) return null;
  const text = node.getTextContent();
  if (anchor.offset !== text.length) return null;
  const paragraph = node.getParent();
  if (!$isElementNode(paragraph) || paragraph.getPreviousSibling() !== null) return null;
  if (node.getPreviousSibling() !== null) return null;
  const command = leadingCommand(text, commandCatalog);
  // `leadingCommand` accepts leading whitespace (the wire text does too), so
  // the same draft must become one token while it is being typed, not only
  // after it is sent or restored.
  return command && command.end === text.length && text.slice(0, command.start).trim() === '' ? command : null;
}

/** Insert text that may contain newlines, preserving them as line breaks. */
function $insertPlainText(text: string): void {
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return;
    if (index > 0) selection.insertNodes([$createLineBreakNode()]);
    if (line) {
      const next = $getSelection();
      if ($isRangeSelection(next)) next.insertText(line);
    }
  });
}

/** Delete the active `@query` range, leaving the selection where it started. */
function $removeMentionRange(point: MentionPoint | null): void {
  if (!point) return;
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
  const startNode = $getNodeByKey(point.nodeKey);
  if (!$isTextNode(startNode)) return;
  const range = $createRangeSelection();
  range.anchor.set(startNode.getKey(), point.offset, 'text');
  range.focus.set(selection.anchor.key, selection.anchor.offset, selection.anchor.type);
  $setSelection(range);
  range.removeText();
}

/** Ensure there is a selection at the end of the content before inserting. */
function $selectEndIfNeeded(): void {
  if ($isRangeSelection($getSelection())) return;
  $getRoot().selectEnd();
}

/**
 * A reference inserted right after a word needs one separating space, or the
 * `@` runs into the word and neither the chip nor the server's parser sees a
 * token boundary. An empty draft and a caret after whitespace need none.
 */
function $caretNeedsSpace(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
  const anchor = selection.anchor;
  if (anchor.type !== 'text') return false;
  const node = anchor.getNode();
  if (!$isTextNode(node)) return false;
  const before = node.getTextContent().slice(0, anchor.offset);
  return before.length > 0 && !/\s$/u.test(before);
}

function EditorBridge({
  value,
  onChange,
  textRequest,
  onMention,
  onPasteImages,
  ariaLabel,
  placeholder,
  disabled = false,
  focusRequest,
  commandCatalog = [],
  handleRef,
}: Props & { handleRef: React.ForwardedRef<ComposerEditorHandle> }) {
  const [editor] = useLexicalComposerContext();
  const onChangeRef = useRef(onChange);
  const onMentionRef = useRef(onMention);
  const onPasteImagesRef = useRef(onPasteImages);
  const commandCatalogRef = useRef(commandCatalog);
  onChangeRef.current = onChange;
  onMentionRef.current = onMention;
  onPasteImagesRef.current = onPasteImages;
  commandCatalogRef.current = commandCatalog;
  const lastSerialized = useRef<string | null>(null);
  const lastMention = useRef<string | null>(null);
  /** A keystroke changed the draft; a programmatic fill does not count. */
  const userEdited = useRef(false);
  /** The catalog was already available when the editor mounted. */
  const catalogReady = useRef((commandCatalog?.length ?? 0) > 0);
  const mentionPoint = useRef<MentionPoint | null>(null);
  const dismissedQuery = useRef<string | null>(null);
  const composing = useRef(false);
  // Start at zero, not at the incoming value: a request the page made before
  // the editor mounted (entering a conversation focuses it) still lands. A
  // plain mount sends no request, so it does not steal the caret.
  const lastFocusRequest = useRef(0);

  const reportMention = (): void => {
    const point = $readMention();
    mentionPoint.current = point;
    if (point === null) {
      if (dismissedQuery.current !== null) dismissedQuery.current = null;
      if (lastMention.current === null) return;
      lastMention.current = null;
      onMentionRef.current(null);
      return;
    }
    if (dismissedQuery.current !== null && dismissedQuery.current !== point.query) {
      dismissedQuery.current = null;
    }
    const identity = `${point.query}\u0000${dismissedQuery.current === point.query ? 1 : 0}`;
    if (lastMention.current === identity) return;
    lastMention.current = identity;
    onMentionRef.current(dismissedQuery.current === point.query ? null : { query: point.query });
  };

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    const removeUpdate = editor.registerUpdateListener(({ editorState, tags }) => {
      editorState.read(() => {
        const serialized = $serialize();
        if (serialized !== lastSerialized.current) {
          lastSerialized.current = serialized;
          // A fill from the page is already known there. Reporting it as a
          // keystroke would mark a stored draft dirty and open the typing
          // window for a programmatic change.
          if (!tags.has('history-merge')) {
            userEdited.current = true;
            onChangeRef.current(serialized);
          }
        }
        if (!composing.current) reportMention();
      });
    });
    return removeUpdate;
  }, [editor]);

  useEffect(() => {
    const removeEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (composing.current) return false;
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return false;
        event?.preventDefault();
        selection.insertNodes([$createLineBreakNode()]);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const removeBackspace = editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        const anchor = selection.anchor;
        const node = anchor.getNode();
        const previous =
          $isTextNode(node) && anchor.offset === 0
            ? node.getPreviousSibling()
            : $isElementNode(node) && anchor.offset > 0
              ? (node.getChildAtIndex(anchor.offset - 1) ?? null)
              : null;
        if (!$isSessionChipNode(previous) && !$isFileChipNode(previous) && !$isCommandChipNode(previous)) {
          return false;
        }
        event?.preventDefault();
        previous.remove();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    // A known command becomes one token the moment its name is followed by a
    // space; the space itself is inserted here, so the wire text is unchanged.
    const removeCommandSpace = editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event) => {
        if (composing.current || event.key !== ' ') return false;
        const command = $commandBeforeCaret(commandCatalogRef.current);
        const selection = $getSelection();
        if (!command || !$isRangeSelection(selection) || !selection.isCollapsed()) return false;
        const node = selection.anchor.getNode();
        if (!$isTextNode(node)) return false;
        const parent = node.getParent();
        if (!$isElementNode(parent)) return false;
        event.preventDefault();
        const index = node.getIndexWithinParent();
        node.remove();
        const space = $createTextNode(' ');
        parent.splice(index, 0, [$createCommandChipNode(command.token, command.description), space]);
        const range = $createRangeSelection();
        range.anchor.set(space.getKey(), 1, 'text');
        range.focus.set(space.getKey(), 1, 'text');
        $setSelection(range);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const removePaste = editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        const clipboard = event instanceof ClipboardEvent ? event.clipboardData : null;
        if (!clipboard) return false;
        const images = Array.from(clipboard.files).filter((file) => file.type.startsWith('image/'));
        if (images.length > 0 && onPasteImagesRef.current(images)) {
          event.preventDefault();
          return true;
        }
        const text = clipboard.getData('text/plain');
        if (!text) return false;
        event.preventDefault();
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection) && !selection.isCollapsed()) selection.removeText();
          $insertPlainText(text);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const removeCompositionStart = editor.registerCommand(
      COMPOSITION_START_COMMAND,
      () => {
        composing.current = true;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const removeCompositionEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        composing.current = false;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      removeEnter();
      removeBackspace();
      removeCommandSpace();
      removePaste();
      removeCompositionStart();
      removeCompositionEnd();
    };
  }, [editor]);

  const valueRef = useRef(value);
  valueRef.current = value;
  useLayoutEffect(() => {
    // A request, not a value change, is what makes the page authoritative:
    // typing leaves the page's copy behind, and applying that stale copy would
    // erase the keystrokes since it was rendered. Layout timing matters here:
    // the fill must land before the browser can deliver the next keystroke.
    if (composing.current) return;
    const next = valueRef.current;
    const current = editor.getEditorState().read(() => $serialize());
    if (current === next) {
      lastSerialized.current = next;
      return;
    }
    lastSerialized.current = next;
    userEdited.current = false;
    editor.update(() => {
      $addUpdateTag('history-merge');
      $replaceAll(next, commandCatalogRef.current);
    });
  }, [editor, textRequest]);

  useEffect(() => {
    // Capabilities arrive after the composer mounts, so a restored draft that
    // starts with `/goal` (or any command) is plain text at first. Once the
    // catalog lands, retokenize that untouched draft; a draft the reader has
    // typed into keeps its own text and tokenizes on the next typed space.
    if (commandCatalog.length === 0) {
      catalogReady.current = false;
      return;
    }
    if (catalogReady.current) return;
    catalogReady.current = true;
    // A composition in progress owns the text and the caret; rewriting the
    // editor now would drop the half-typed word. The draft stays plain until
    // the next space or reload.
    if (userEdited.current || composing.current) return;
    editor.update(() => {
      const text = $getRoot().getTextContent();
      if (!leadingCommand(text, commandCatalog)) return;
      // The reader may already have clicked into the restored draft; keep
      // their caret where it was instead of jumping to the end.
      const focused = Boolean($getEditor().getRootElement()?.contains(document.activeElement));
      const offsets = focused ? $captureSelectionOffsets() : null;
      $addUpdateTag('history-merge');
      $replaceAll(text, commandCatalog);
      if (offsets) $restoreSelectionOffsets(offsets.anchor, offsets.focus);
    });
  }, [commandCatalog, editor]);

  useEffect(() => {
    // The request counter starts at 0; a mount with 0 must not steal the caret.
    if (focusRequest === undefined || focusRequest === 0 || focusRequest === lastFocusRequest.current) return;
    // A disabled composer cannot take focus (entry usually asks before the
    // socket and project list are ready). Wait, without consuming the request.
    if (disabled) return;
    lastFocusRequest.current = focusRequest;
    editor.focus();
    // `editor.focus`'s own callback runs outside an active editor state in this
    // version, so the caret is placed by a separate update.
    editor.update(() => {
      $addUpdateTag('history-merge');
      $getRoot().selectEnd();
    });
  }, [editor, focusRequest, disabled]);

  useImperativeHandle(
    handleRef,
    () => ({
      focus: () => editor.focus(),
      focusEnd: () => {
        editor.focus();
        editor.update(() => {
          $addUpdateTag('history-merge');
          $getRoot().selectEnd();
        });
      },
      insertText: (text) => {
        editor.update(() => {
          $selectEndIfNeeded();
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;
          const anchor = selection.anchor;
          const node = anchor.getNode();
          const before = $isTextNode(node) ? node.getTextContent().slice(0, anchor.offset) : '';
          const lead = before && !/\s$/u.test(before) && /^[@/]/u.test(text) ? ' ' : '';
          selection.insertText(lead + text);
        });
        editor.focus();
      },
      insertFile: (file) => {
        editor.update(() => {
          $removeMentionRange(mentionPoint.current);
          $selectEndIfNeeded();
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;
          const lead = $caretNeedsSpace() ? [$createTextNode(' ')] : [];
          selection.insertNodes([...lead, $createFileChipNode(file.path, file.kind), $createTextNode(' ')]);
          mentionPoint.current = null;
          dismissedQuery.current = null;
        });
        editor.focus();
      },
      drillMention: (path) => {
        editor.update(() => {
          $removeMentionRange(mentionPoint.current);
          $selectEndIfNeeded();
          const selection = $getSelection();
          if ($isRangeSelection(selection)) selection.insertText(formatFileMention(path, 'dir'));
          mentionPoint.current = null;
          dismissedQuery.current = null;
        });
        editor.focus();
      },
      resetMention: () => {
        editor.update(() => {
          $removeMentionRange(mentionPoint.current);
          $selectEndIfNeeded();
          const selection = $getSelection();
          if ($isRangeSelection(selection)) selection.insertText('@');
          mentionPoint.current = null;
          dismissedQuery.current = null;
        });
        editor.focus();
      },
      insertSession: (reference) => {
        editor.update(() => {
          $removeMentionRange(mentionPoint.current);
          $selectEndIfNeeded();
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;
          const lead = $caretNeedsSpace() ? [$createTextNode(' ')] : [];
          selection.insertNodes([
            ...lead,
            $createSessionChipNode(formatSessionReferenceMention(reference), reference.label, reference.sessionId),
            $createTextNode(' '),
          ]);
          mentionPoint.current = null;
          dismissedQuery.current = null;
        });
        editor.focus();
      },
      insertMentionTrigger: () => {
        editor.update(() => {
          $selectEndIfNeeded();
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;
          const anchor = selection.anchor;
          const node = anchor.getNode();
          const before = $isTextNode(node) ? node.getTextContent().slice(0, anchor.offset) : '';
          const last = before.slice(-1);
          selection.insertText(!last || /\s/u.test(last) ? '@' : ' @');
        });
        editor.focus();
      },
      insertCommandTrigger: () => {
        const current = editor.getEditorState().read(() => $serialize());
        if (current.trim().length > 0) return false;
        editor.update(() => {
          $replaceAll('/', commandCatalogRef.current);
        });
        editor.focus();
        return true;
      },
      replaceCommand: (name, rest, description) => {
        editor.update(() => {
          $replaceAllWithCommand(name, rest, description);
        });
        editor.focus();
      },
      dismissMention: () => {
        dismissedQuery.current = mentionPoint.current?.query ?? null;
        lastMention.current = null;
        onMentionRef.current(null);
      },
      closeMention: () => {
        lastMention.current = null;
        onMentionRef.current(null);
      },
    }),
    [editor],
  );

  return (
    <PlainTextPlugin
      placeholder={placeholder}
      ErrorBoundary={LexicalErrorBoundary}
      contentEditable={
        <ContentEditable
          className="composer-input"
          aria-label={ariaLabel}
          aria-multiline="true"
          role="textbox"
          spellCheck
        />
      }
    />
  );
}

/** Composer text surface with inline `@session` chips. */
export const ComposerEditor = forwardRef<ComposerEditorHandle, Props>(function ComposerEditor(props, ref) {
  const initialValue = useRef(props.value);
  const initialCommands = useRef(props.commandCatalog ?? []);
  const initialConfig = useRef({
    namespace: 'hermit-composer',
    nodes: [SessionChipNode, FileChipNode, CommandChipNode],
    onError: (error: Error) => {
      console.error('[composer] editor error', error);
    },
    editorState: () => {
      $replaceAll(initialValue.current, initialCommands.current);
    },
  }).current;
  return (
    <LexicalComposer initialConfig={initialConfig}>
      <HistoryPlugin />
      <EditorBridge {...props} handleRef={ref} />
    </LexicalComposer>
  );
});

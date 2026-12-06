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
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  $getEditor,
  type LexicalNode,
} from 'lexical';
import {
  formatSessionReferenceMention,
  sessionReferenceSegments,
  type SessionReference,
} from '@hermit/protocol/session-reference';
import { activeMentionQuery } from '../../utils/mention';
import { formatFileMention } from '@hermit/protocol/file-mention';
import { $createFileChipNode, $isFileChipNode, FileChipNode, type FileChipKind } from './fileChipNode';
import { $createSessionChipNode, $isSessionChipNode, SessionChipNode } from './sessionChipNode';

/** Imperative actions the composer bar needs from the surface. */
export interface ComposerEditorHandle {
  /** Focus without moving the caret. */
  focus: () => void;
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
  if ($isSessionChipNode(node) || $isFileChipNode(node)) return node.getToken();
  if ($isTextNode(node)) return node.getTextContent();
  if (node.getType() === 'linebreak') return '\n';
  if ($isElementNode(node))
    return node
      .getChildren()
      .map((child) => serializeNode(child))
      .join('');
  return '';
}

/** Replace the whole editor with the wire text (draft switches, slash picks). */
function $replaceAll(value: string): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  for (const segment of sessionReferenceSegments(value)) {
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
  handleRef,
}: Props & { handleRef: React.ForwardedRef<ComposerEditorHandle> }) {
  const [editor] = useLexicalComposerContext();
  const onChangeRef = useRef(onChange);
  const onMentionRef = useRef(onMention);
  const onPasteImagesRef = useRef(onPasteImages);
  onChangeRef.current = onChange;
  onMentionRef.current = onMention;
  onPasteImagesRef.current = onPasteImages;
  const lastSerialized = useRef<string | null>(null);
  const lastMention = useRef<string | null>(null);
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
          if (!tags.has('history-merge')) onChangeRef.current(serialized);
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
        if (!$isSessionChipNode(previous) && !$isFileChipNode(previous)) return false;
        event?.preventDefault();
        previous.remove();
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
    editor.update(() => {
      $addUpdateTag('history-merge');
      $replaceAll(next);
    });
  }, [editor, textRequest]);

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
          $replaceAll('/');
        });
        editor.focus();
        return true;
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
  const initialConfig = useRef({
    namespace: 'hermit-composer',
    nodes: [SessionChipNode, FileChipNode],
    onError: (error: Error) => {
      console.error('[composer] editor error', error);
    },
    editorState: () => {
      $replaceAll(initialValue.current);
    },
  }).current;
  return (
    <LexicalComposer initialConfig={initialConfig}>
      <HistoryPlugin />
      <EditorBridge {...props} handleRef={ref} />
    </LexicalComposer>
  );
});

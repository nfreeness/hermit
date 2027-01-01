import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import type {
  AgentBackend,
  AgentBackendInfo,
  ContextUsage,
  FileSearchItem,
  GoalState,
  ImageRef,
  ModelInfo,
  PermissionMode,
  QueueState,
  SessionPromptSummary,
  SessionSummary,
  SkillRef,
  SlashCommandInfo,
  SystemPromptInfo,
} from '@hermit/protocol';
import { MAX_SESSION_REFERENCES, parseSessionReferences } from '@hermit/protocol/session-reference';
import { matchTextQuery, parsePathListing } from '@hermit/protocol/search';
import { api, imageUrl } from '../api';
import { ComposerEditor, type ComposerEditorHandle } from './ui/ComposerEditor';
import { matchSessionsForMention, projectLabel } from '../utils/mention';
import { slashEntries, type SlashEntry } from '../utils/slashCommands';
import { commandEntry } from '../utils/commandTokens';
import { useCommandCatalog } from '../state/commandCatalog';
import { useSessionStructureVersion } from '../state/clientStoreHooks';
import { useClientStores } from '../state/clientStoreContext';
import { ContextRing } from './ContextRing';
import { ModelSelector } from './ModelSelector';
import { PaletteRow } from './ui/PaletteRow';
import { SlashPalette } from './SlashPalette';
import { Tip } from './ui/Tooltip';
import { PopoverLayer } from './ui/PopoverLayer';
import type { ToastNotify } from './ui/Toast';
import { ghostMotionAllowed, mountFrozenGhost, visibleGhostRect, type MountedFrozenGhost } from './ui/overlayGhost';
import { addEnteringKeys, createAttachmentKey, MAX_IMAGES, retainEnteringKeys } from '../state/attachments';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { usePointerMoved } from './ui/usePointerMoved';
import { useOverlayBack } from '../utils/overlayBack';
import { readSessionDrag, SESSION_DRAG_MIME, sessionDropDecision } from '../utils/sessionDrag';
import { classifyDroppedFiles, directoriesIn } from '../utils/droppedFiles';
import { desktopPathForFile } from '../desktop';
import { supportsFeature } from '../utils/backend';
import { filterPermissionOptions } from '../utils/permissionModes';
import { applyGoalEditEvent, planGoalStart, type GoalStartMessage } from '../utils/goalEditing';
import { composerSendMode } from '../utils/sendMode';
import { QueuePanel } from './QueuePanel';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRight,
  ClipboardListIcon,
  CodeXmlIcon,
  FileSearchIcon,
  FileIcon,
  FolderIcon,
  HandIcon,
  ImageIcon,
  LockIcon,
  MessageIcon,
  PaperclipIcon,
  PlusIcon,
  ShieldExclamationPointIcon,
  SparkIcon,
  TargetIcon,
  TerminalIcon,
  XIcon,
} from './Icons';
import { t } from '@lingui/core/macro';
import { i18n } from '../i18n/core';

/**
 * Plan is Claude Code's own permission mode; a goal is a session Stop hook set
 * by `/goal`. They are orthogonal, so plan is the only thing this switch holds.
 */
export type ChatMode = 'normal' | 'plan';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_BYTES = 20 * 1024 * 1024;
const ENTER_ANIMATION_MS = 140;
const ENTER_FALLBACK_MS = 80;
const ENTER_ANIMATION_NAME = 'image-chip-in';

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
/** One row of the `@` panel, in display order. */
type MentionItem = { kind: 'session'; session: SessionSummary } | { kind: 'file'; file: FileSearchItem };

function buildPermissionOptions(): {
  value: PermissionMode;
  label: string;
  hint: string;
  icon: ReactNode;
  dividerBefore?: boolean;
}[] {
  return [
    {
      value: 'auto',
      label: t`自动`,
      hint: t`由 Claude 判断是否放行`,
      icon: <SparkIcon size={14} />,
    },
    { value: 'default', label: t`手动`, hint: t`危险操作前询问`, icon: <HandIcon size={14} /> },
    {
      value: 'acceptEdits',
      label: t`自动接受编辑`,
      hint: t`文件编辑不再询问`,
      icon: <CodeXmlIcon size={14} />,
    },
    {
      value: 'dontAsk',
      label: t`不询问`,
      hint: t`只执行已允许的操作，其余拒绝`,
      icon: <LockIcon size={14} />,
      dividerBefore: true,
    },
    {
      value: 'bypassPermissions',
      label: t`全部放行`,
      hint: t`不再询问任何操作`,
      icon: <ShieldExclamationPointIcon size={14} />,
    },
  ];
}

let PERMISSION_OPTIONS = buildPermissionOptions();
i18n.on('change', () => {
  PERMISSION_OPTIONS = buildPermissionOptions();
});

export interface ComposerGoalActions {
  startGoal: (condition?: string) => void;
  cancelGoalEdit: () => void;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  /**
   * Bumped when `value` is a fill from outside. Typing keeps the live text
   * here, so the parent's value can be stale; the counter is what tells the
   * editor a fill is authoritative even when the string did not change.
   */
  textRequest?: number;
  images: ImageRef[];
  /** One unique instance key per image, parallel to `images`. */
  imageKeys: string[];
  /** Conversation id, or `new:<projectPath>` for a fresh chat. */
  attachmentScope: string;
  /** Bumped when the draft's images are truly cleared (send / fork). */
  imagesClearRequest: number;
  /** Append newly uploaded images to the latest list; returns keys that fit. */
  onAddImages: (incoming: { image: ImageRef; key: string }[]) => string[];
  /** Remove one image by instance key from the latest list. */
  onRemoveImage: (key: string) => void;
  onSend: () => void;
  onStop: () => void;
  onInterject: (mode: 'now' | 'queue') => void;
  /** The model is working on a turn right now. */
  running: boolean;
  /**
   * The turn is over but the run still owns the session on background tasks.
   * Sending a message opens a new turn inside it, like the CLI's prompt.
   */
  paused?: boolean;
  disabled?: boolean;
  chatMode: ChatMode;
  onTogglePlan: () => void;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  /** Context-window usage, shown left of the model picker outside new chats. */
  context: ContextUsage | null;
  onCompact: () => void;
  models: ModelInfo[];
  /** The model list for this runtime is still being read. */
  modelsLoading?: boolean;
  selectedModel: string | null;
  effectiveModel?: string | null;
  onModelChange: (model: string | null) => void;
  /** The system prompt fixed into this conversation, when it has one. */
  prompt?: SessionPromptSummary;
  /** A created conversation whose prompt binding was never recorded. */
  promptUnrecorded?: boolean;
  /** Why the model list could not be read, when the fetch failed. */
  modelsError?: string | null;
  /** Runtime of this conversation; builtin prompt rows belong to it. */
  backend?: AgentBackend | null;
  /** The draft's runtime, while it can still be changed. */
  draftBackend?: AgentBackend | null;
  /** Picks the draft's runtime; absent once the conversation exists. */
  onSelectBackend?: (backend: AgentBackend) => void;
  /** The account's pinned runtimes, shown in the harness header when many exist. */
  pinnedBackends?: readonly AgentBackend[];
  /** Pin toggle on the harness page; absent hides the control. */
  onTogglePinnedBackend?: (backend: AgentBackend) => void;
  /** A created conversation: its runtime is a read-only identity. */
  created?: boolean;
  /** Registered runtimes; permission rows, goal and compact follow their declarations. */
  backends?: readonly AgentBackendInfo[] | null;
  /** User-defined prompts, without the builtin rows. */
  prompts: SystemPromptInfo[];
  /** A created conversation cannot switch prompts. */
  promptLocked: boolean;
  onPromptChange: (id: string) => void;
  onManagePrompts: () => void;
  selectedEffort: string | null;
  onEffortChange: (effort: string | null) => void;
  selectedFastMode: boolean | null;
  observedFastMode?: boolean;
  onFastModeChange: (fastMode: boolean | null) => void;
  selectedUltracode: boolean | null;
  observedUltracode?: boolean;
  observedUltracodeAvailable?: boolean;
  onUltracodeChange: (ultracode: boolean | null) => void;
  onRefreshModels: () => void;
  refreshingModels?: boolean;
  commands: SlashCommandInfo[];
  /** Skills the current runtime + cwd can invoke; listed beside commands. */
  skills?: SkillRef[];
  goal: GoalState | null;
  /** Editing state lives beside the goal bar in the page so it survives a control dock swap. */
  goalEditing: boolean;
  onGoalEditingChange: (editing: boolean) => void;
  /** Page-level goal bar writes into this composer through these actions. */
  goalActionsRef?: { current: ComposerGoalActions | null };
  onExitPlan: () => void;
  onToast: ToastNotify;
  placeholder: string;
  cwd: string | null;
  /** The conversation being written, which cannot reference itself. */
  currentSessionId?: string | null;
  queue: QueueState | null;
  onEditQueue: (itemId: string, text: string) => void;
  onRemoveQueue: (itemId: string) => void;
  onSendQueueNow: (itemId?: string) => void;
  onResumeQueue: () => void;
  onPreviewImage: (sources: string[], index: number, name?: string) => void;
  /** New-chat layout: taller card in the draft column. */
  draft?: boolean;
  /** Bumped by the ⌘L shortcut to put the caret back in the textarea. */
  focusRequest?: number;
}

export function Composer({
  value,
  onChange,
  textRequest,
  images,
  imageKeys,
  attachmentScope,
  imagesClearRequest,
  onAddImages,
  onRemoveImage,
  onSend,
  onStop,
  onInterject,
  running,
  paused = false,
  disabled,
  chatMode,
  onTogglePlan,
  permissionMode,
  onPermissionModeChange,
  context,
  onCompact,
  models,
  modelsLoading = false,
  selectedModel,
  effectiveModel,
  onModelChange,
  prompt,
  promptUnrecorded,
  modelsError,
  backend,
  draftBackend,
  onSelectBackend,
  pinnedBackends = [],
  onTogglePinnedBackend,
  created = false,
  backends = null,
  prompts,
  promptLocked,
  onPromptChange,
  onManagePrompts,
  selectedEffort,
  onEffortChange,
  selectedFastMode,
  observedFastMode,
  onFastModeChange,
  selectedUltracode,
  observedUltracode,
  observedUltracodeAvailable,
  onUltracodeChange,
  onRefreshModels,
  refreshingModels,
  commands,
  skills = [],
  goal,
  goalEditing,
  onGoalEditingChange,
  goalActionsRef,
  onExitPlan,
  onToast,
  placeholder,
  cwd,
  currentSessionId = null,
  queue,
  onEditQueue,
  onRemoveQueue,
  onSendQueueNow,
  onResumeQueue,
  onPreviewImage,
  draft = false,
  focusRequest = 0,
}: Props) {
  // The editor owns the live text. Mirroring it here keeps the command palette
  // and the send button in step with typing without lifting every keystroke to
  // the page, which would re-render the whole workbench.
  const [text, setText] = useState(value);
  const [editorTextRequest, setEditorTextRequest] = useState(0);
  // Only a new request makes `value` authoritative. The page passes its copy
  // of the text on every render, and a render that started before a keystroke
  // can carry an older string; trusting `value` itself would erase that key.
  // Adjusting during render (React's "derive state from props" pattern) hands
  // the fill to the editor in the same commit, before the next keystroke can
  // reach the still-old editor.
  const valueRef = useRef(value);
  valueRef.current = value;
  const [handledTextRequest, setHandledTextRequest] = useState(textRequest ?? 0);
  if ((textRequest ?? 0) !== handledTextRequest) {
    setHandledTextRequest(textRequest ?? 0);
    setText(valueRef.current);
    setEditorTextRequest((current) => current + 1);
  }
  /** A fill the composer makes itself (a slash pick, Escape). */
  const replaceText = (next: string) => {
    setText(next);
    setEditorTextRequest((current) => current + 1);
    onChange(next);
  };
  const changeText = (next: string) => {
    setText(next);
    onGoalEditingChange(applyGoalEditEvent(goalEditing, { type: 'input', text: next }).editing);
    onChange(next);
  };
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  // The same catalog a sent bubble reads, so a picked or written command
  // becomes the same token in both places.
  const commandEntries = useCommandCatalog();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const plusRef = useRef<HTMLDivElement | null>(null);
  const permissionRef = useRef<HTMLDivElement | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  // Both pill menus float above the page: back dismisses them first.
  useOverlayBack(plusOpen, () => setPlusOpen(false));
  useOverlayBack(permissionOpen, () => setPermissionOpen(false));
  const [uploading, setUploading] = useState(0);
  const [enteringKeys, setEnteringKeys] = useState<Set<string>>(() => new Set());
  const enteringTimersRef = useRef(new Map<string, number>());
  const deleteGhostRef = useRef<MountedFrozenGhost | null>(null);
  const mountedRef = useRef(true);
  const scopeRef = useRef(attachmentScope);
  scopeRef.current = attachmentScope;
  const previousScopeRef = useRef(attachmentScope);
  const previousClearRequestRef = useRef(imagesClearRequest);

  const clearDeleteGhost = () => {
    const ghost = deleteGhostRef.current;
    deleteGhostRef.current = null;
    ghost?.dispose();
  };

  const clearEnteringTimers = () => {
    for (const timer of enteringTimersRef.current.values()) window.clearTimeout(timer);
    enteringTimersRef.current.clear();
  };

  const resetEntering = () => {
    clearEnteringTimers();
    setEnteringKeys((current) => (current.size > 0 ? new Set() : current));
  };

  const dropEnteringKey = (key: string) => {
    const timer = enteringTimersRef.current.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      enteringTimersRef.current.delete(key);
    }
    setEnteringKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  /** Only keys returned by this mount's uploads animate in; reduced motion skips. */
  const markEntering = (addedKeys: string[]) => {
    if (addedKeys.length === 0 || prefersReducedMotion()) return;
    setEnteringKeys((current) => addEnteringKeys(current, addedKeys, false));
    for (const key of addedKeys) {
      const existing = enteringTimersRef.current.get(key);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        enteringTimersRef.current.delete(key);
        setEnteringKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, ENTER_ANIMATION_MS + ENTER_FALLBACK_MS);
      enteringTimersRef.current.set(key, timer);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearEnteringTimers();
      clearDeleteGhost();
    };
  }, []);

  // Attachment ghosts end only on explicit lifecycle events, never just because
  // the list became empty: deleting the last image must still fade its ghost.
  useEffect(() => {
    if (previousScopeRef.current === attachmentScope) return;
    previousScopeRef.current = attachmentScope;
    resetEntering();
    clearDeleteGhost();
  }, [attachmentScope]);

  useEffect(() => {
    if (previousClearRequestRef.current === imagesClearRequest) return;
    previousClearRequestRef.current = imagesClearRequest;
    resetEntering();
    clearDeleteGhost();
  }, [imagesClearRequest]);

  useEffect(() => {
    setEnteringKeys((current) => retainEnteringKeys(current, imageKeys));
  }, [imageKeys]);

  const removeChipImage = (event: ReactMouseEvent<HTMLButtonElement>, key: string) => {
    const chip = event.currentTarget.closest<HTMLElement>('.image-chip');
    clearDeleteGhost();
    if (chip && ghostMotionAllowed()) {
      const rect = visibleGhostRect(chip);
      if (rect) {
        const ghost = mountFrozenGhost({
          root: { source: chip, rect, motion: 'scale', scaleTo: 0.92 },
          zSource: chip,
          className: 'image-chip-ghost',
        });
        if (ghost) deleteGhostRef.current = ghost;
      }
    }
    dropEnteringKey(key);
    onRemoveImage(key);
  };
  // Stop stays mounted through its short exit so the same button can fade
  // out; only the phase is kept here, content comes from the live turn.
  const [stopPhase, setStopPhase] = useState<'hidden' | 'shown' | 'leaving'>(() => (running ? 'shown' : 'hidden'));
  const stopRef = useRef<HTMLButtonElement | null>(null);
  if (running && stopPhase !== 'shown') {
    setStopPhase('shown');
  } else if (!running && stopPhase === 'shown') {
    const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setStopPhase(reduced ? 'hidden' : 'leaving');
  }
  useLayoutEffect(() => {
    if (stopPhase !== 'leaving') return;
    if (document.activeElement === stopRef.current) stopRef.current?.blur();
    const timer = window.setTimeout(() => {
      setStopPhase((current) => (current === 'leaving' ? 'hidden' : current));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [stopPhase]);
  const [dragOver, setDragOver] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  // The `@` panel is driven by the editor's caret, not by scanning the whole
  // draft: only the text right before the caret can open it.
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<FileSearchItem[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const mentionSeq = useRef(0);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);

  useEffect(() => {
    if (!plusOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (plusRef.current?.contains(event.target as Node) || isInsideFloatingLayer(event.target)) return;
      setPlusOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPlusOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [plusOpen]);

  useEffect(() => {
    if (!permissionOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (permissionRef.current?.contains(event.target as Node) || isInsideFloatingLayer(event.target)) return;
      setPermissionOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPermissionOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [permissionOpen]);

  const slashQuery = useMemo(() => {
    const match = /^\/([^\s]*)$/.exec(text);
    return match ? match[1].toLowerCase() : null;
  }, [text]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const nameHits: { entry: SlashEntry; score: number }[] = [];
    const descriptionHits: { entry: SlashEntry; score: number }[] = [];
    for (const entry of slashEntries(commands, skills)) {
      const name = entry.name.replace(/^\/+/, '');
      // A name (or alias) hit outranks a description hit, so `/rev` offers
      // `/review` before a command that merely mentions reviewing.
      let nameScore = matchTextQuery(slashQuery, name);
      for (const alias of entry.aliases ?? []) {
        const aliasScore = matchTextQuery(slashQuery, alias);
        if (aliasScore !== null && (nameScore === null || aliasScore > nameScore)) nameScore = aliasScore;
      }
      if (nameScore !== null) {
        nameHits.push({ entry, score: nameScore + 4 });
        continue;
      }
      // Descriptions match as a solid substring: a long skill blurb would
      // otherwise match most letter combinations.
      if (entry.description?.toLowerCase().includes(slashQuery)) {
        descriptionHits.push({ entry, score: 0 });
      }
    }
    // Descriptions only speak when no name does: a long skill blurb matches
    // most letter combinations and would otherwise bury the real name hits.
    // An empty query keeps the CLI's order: every score ties, and the whole
    // list shows — the palette scrolls instead of truncating.
    const scored = nameHits.length > 0 ? nameHits : descriptionHits;
    scored.sort((a, b) => b.score - a.score);
    return scored.map((hit) => hit.entry);
  }, [commands, skills, slashQuery]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  // Both candidate groups belong to the same `@query`; a slash command owns
  // the whole draft, so it suppresses the mention panel outright.
  const mentionActive = slashQuery === null && mentionQuery !== null;
  /** `@` alone is not a query: it offers recent sessions and how to search. */
  const mentionEmpty = mentionActive && (mentionQuery ?? '').trim() === '';
  /** A drilled `@folder/` browses that folder instead of searching. */
  const mentionListing = mentionActive && mentionQuery !== null ? parsePathListing(mentionQuery) : null;
  const mentionCrumbs = mentionListing === null ? [] : mentionListing.split('/').filter(Boolean);
  const sessionStore = useClientStores().sessions;
  const structureVersion = useSessionStructureVersion();
  const mentionSessions = useMemo(
    () =>
      mentionActive && mentionQuery !== null && mentionListing === null
        ? matchSessionsForMention(sessionStore.getStructureSnapshot(), mentionQuery, {
            currentSessionId,
            currentProjectPath: cwd,
          })
        : [],
    [mentionActive, mentionQuery, mentionListing, structureVersion, sessionStore, currentSessionId, cwd],
  );
  // The previous list stays on screen while the next query loads, so typing or
  // drilling never collapses the panel to a skeleton and back.
  const mentionFileResults = mentionFiles;
  const mentionItems: MentionItem[] = [
    ...mentionSessions.map((session) => ({ kind: 'session' as const, session })),
    ...mentionFileResults.map((file) => ({ kind: 'file' as const, file })),
  ];
  // An empty result is not a panel: it closes instead of saying "no matches".
  // The bare `@` stays open so its hint can teach the search.
  const mentionOpen = mentionActive && (mentionItems.length > 0 || mentionLoading || mentionEmpty);
  const mentionActiveIndex = mentionItems.length > 0 ? Math.min(mentionIndex, mentionItems.length - 1) : 0;
  // Either palette can appear under the pointer that typed the trigger. Until
  // the pointer really moves, the highlighted row stays the keyboard's, not
  // whichever row the new panel landed beneath.
  const hoverArmed = usePointerMoved(mentionOpen || slashMatches.length > 0);

  // File search runs only while a mention is open; a 120 ms pause keeps a fast
  // typist from starting a search per keystroke. Rows from the previous query
  // stay visible until the new answer lands.
  const filesQuery = mentionActive && !mentionEmpty ? mentionQuery : null;
  useEffect(() => {
    if (filesQuery === null || !cwd) {
      mentionSeq.current += 1;
      setMentionFiles([]);
      setMentionLoading(false);
      return;
    }
    const seq = ++mentionSeq.current;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .searchFiles(cwd, filesQuery, 50)
        .then((result) => {
          if (seq !== mentionSeq.current) return;
          setMentionFiles(result.files);
          setMentionLoading(false);
        })
        .catch(() => {
          if (seq !== mentionSeq.current) return;
          setMentionFiles([]);
          setMentionLoading(false);
        });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [filesQuery, cwd]);

  const pickSlash = (entry: SlashEntry) => {
    const name = entry.name.replace(/^\/+/, '');
    editorRef.current?.replaceCommand(name, ' ', entry.description);
  };

  /**
   * A goal is the runtime's own `/goal` command, so the composer is its only
   * editor: "new goal" writes the command and the condition is typed like any
   * other text. No second input surface, and no goal-only draft state.
   */
  const startGoal = (condition?: string) => {
    // The menu item unmounts on click and the editor takes a new value in the
    // same commit; focusing after that commit is what keeps the caret here.
    const focusComposer = () => window.setTimeout(() => editorRef.current?.focusEnd(), 0);
    const writeGoal = (rest: string) => {
      // A known command is a token even before the catalog arrives; the
      // description is the only part that waits for it.
      editorRef.current?.replaceCommand('goal', rest, commandEntry('goal', commandEntries)?.description);
      focusComposer();
    };
    const startToast = (message: GoalStartMessage) =>
      message === 'clear_input'
        ? t`清空输入后编辑目标`
        : message === 'goal_draft_conflict'
          ? t`输入框已有目标草稿，请先发送或清空`
          : t`清空输入后使用命令`;
    const plan = planGoalStart(text, condition);
    if (plan.kind === 'toast') {
      // Editing a live goal replaces the condition; a draft already in the box
      // would be overwritten, so it has to be dealt with first. That includes
      // another goal condition the reader is still writing: a second click on
      // the pencil must not silently throw it away.
      onToast(startToast(plan.message));
      focusComposer();
      return;
    }
    if (plan.kind === 'focus') {
      focusComposer();
      return;
    }
    // Text already in the box reads as the condition the user was writing; a
    // live goal edit writes `/goal <condition>` into the same composer.
    writeGoal(plan.rest);
    if (plan.editing) {
      onGoalEditingChange(applyGoalEditEvent(goalEditing, { type: 'edit-condition' }).editing);
    }
  };

  /** Leave goal editing without sending: drop the goal edit draft, keep the goal. */
  const cancelGoalEdit = () => {
    const effect = applyGoalEditEvent(goalEditing, { type: 'cancel' });
    onGoalEditingChange(effect.editing);
    if (effect.fill !== undefined) replaceText(effect.fill);
  };

  // The goal bar now lives in the page above this dock, so its edit/cancel
  // clicks reach the composer's editor through this action handle.
  useEffect(() => {
    if (!goalActionsRef) return;
    goalActionsRef.current = { startGoal, cancelGoalEdit };
    return () => {
      goalActionsRef.current = null;
    };
  });

  const dismissMention = () => {
    setMentionQuery(null);
    editorRef.current?.dismissMention();
  };

  /** Same as Escape: drop the command trigger, keep whatever else was typed. */
  const dismissSlash = () => {
    replaceText(text.replace(/^\//, ''));
  };

  // The composer's command and `@` panels float over the page like the pill
  // menus above: on a phone the first back closes the panel, not the page.
  useOverlayBack(slashMatches.length > 0, dismissSlash);
  useOverlayBack(mentionOpen, dismissMention);

  const pickMention = (item: MentionItem) => {
    if (item.kind === 'file') {
      // The wire grammar has no escaping: a path with a quote cannot be
      // written as a reference that reads back as itself. Refuse it instead of
      // silently pointing the runtime at a shorter path.
      if (item.file.path.includes('"')) {
        onToast(t`无法引用该路径`, { tone: 'error' });
        return;
      }
      editorRef.current?.insertFile({ path: item.file.path, kind: item.file.kind });
      setMentionQuery(null);
      return;
    }
    const referenced = parseSessionReferences(text);
    if (
      referenced.length >= MAX_SESSION_REFERENCES &&
      !referenced.some((reference) => reference.sessionId === item.session.id)
    ) {
      onToast(t`一条消息最多引用 3 个会话`, { tone: 'error' });
      return;
    }
    editorRef.current?.insertSession({ sessionId: item.session.id, label: item.session.title });
    setMentionQuery(null);
  };

  /** A conversation dragged from the sidebar becomes the same inline reference. */
  const acceptDroppedSession = (session: { sessionId: string; label: string }) => {
    const decision = sessionDropDecision(text, session.sessionId, currentSessionId);
    if (decision === 'self') {
      onToast(t`不能引用当前会话`, { tone: 'error' });
      return;
    }
    if (decision === 'duplicate') {
      onToast(t`该会话已在引用中`, { tone: 'error' });
      editorRef.current?.focus();
      return;
    }
    if (decision === 'limit') {
      onToast(t`一条消息最多引用 3 个会话`, { tone: 'error' });
      return;
    }
    editorRef.current?.insertSession({ sessionId: session.sessionId, label: session.label });
  };

  /** OS drops become the same file/folder references; images keep uploading. */
  const acceptDroppedFiles = (dataTransfer: DataTransfer) => {
    const files = Array.from(dataTransfer.files);
    const dropped = classifyDroppedFiles(files, directoriesIn(dataTransfer.items, files), desktopPathForFile);
    if (dropped.folderWithoutPath) {
      onToast(t`浏览器无法读取文件夹路径，请在桌面 App 中拖入`, { tone: 'error' });
      return;
    }
    if (dropped.unsupportedPath) {
      onToast(t`无法引用该路径`, { tone: 'error' });
      return;
    }
    for (const reference of dropped.references) editorRef.current?.insertFile(reference);
    if (dropped.images.length > 0) void uploadFiles(dropped.images);
  };

  /** Browse into a folder: the query becomes `@that/path/`. */
  const drillMention = (path: string) => {
    if (path.includes('"')) {
      onToast(t`无法引用该路径`, { tone: 'error' });
      return;
    }
    editorRef.current?.drillMention(path);
    setMentionIndex(0);
  };

  // The runtime declares which modes it can run; a mode it does not run must
  // not appear in the menu (its pick would be rejected at send time).
  const permissionOptions = filterPermissionOptions(backends, backend, PERMISSION_OPTIONS);
  const permission =
    permissionOptions.find((item) => item.value === permissionMode) ??
    PERMISSION_OPTIONS.find((item) => item.value === permissionMode);
  // `/compact` and `/goal` are native commands; the runtime without them gets
  // no entry that would send a literal command or be refused.
  const canCompact = supportsFeature(backends, backend, 'compact');
  const canGoal = supportsFeature(backends, backend, 'goal');
  const hasContent = text.trim().length > 0 || images.length > 0;
  const canSend = !disabled && uploading === 0 && hasContent;
  const sendMode = composerSendMode({ running, paused, goal });
  const sendNowInLoop = running && sendMode === 'now';

  const uploadFiles = async (files: File[]) => {
    const candidates = files.filter((file) => file.type.startsWith('image/'));
    if (candidates.length === 0) return;
    const tooLarge = candidates.filter((file) => file.size > MAX_IMAGE_BYTES);
    if (tooLarge.length > 0) onToast(t`单张图片不能超过 10 MB`, { tone: 'error' });
    const accepted = candidates.filter((file) => file.size <= MAX_IMAGE_BYTES);
    const acceptedBytes = accepted.reduce((sum, file) => sum + file.size, 0);
    const batch = acceptedBytes > MAX_BATCH_BYTES;
    const usable = batch ? accepted.slice(0, 1) : accepted;
    if (batch) onToast(t`一次最多上传 20 MB 图片`, { tone: 'error' });
    if (usable.length === 0) return;

    const scope = scopeRef.current;
    setUploading((count) => count + usable.length);
    const results = await Promise.allSettled(usable.map((file) => api.uploadAttachment(file, file.name)));
    // A switch or unmount while the upload was in flight belongs to another
    // draft: drop the results instead of writing them into a new conversation.
    if (!mountedRef.current || scopeRef.current !== scope) {
      if (mountedRef.current) setUploading((count) => Math.max(0, count - usable.length));
      return;
    }
    setUploading((count) => Math.max(0, count - usable.length));
    const uploaded: ImageRef[] = [];
    let failure: string | null = null;
    for (const result of results) {
      if (result.status === 'fulfilled') uploaded.push(result.value.image);
      else failure = result.reason instanceof Error ? result.reason.message : String(result.reason);
    }
    if (uploaded.length > 0) {
      const addedKeys = onAddImages(uploaded.map((image) => ({ image, key: createAttachmentKey() })));
      if (addedKeys.length > 0) markEntering(addedKeys);
      if (addedKeys.length < uploaded.length) onToast(t`最多同时附带 ${MAX_IMAGES} 张图片`, { tone: 'error' });
    }
    if (failure) onToast(failure, { tone: 'error' });
  };

  const submit = (mode: 'now' | 'queue' = 'queue') => {
    if (!canSend) return;
    onGoalEditingChange(applyGoalEditEvent(goalEditing, { type: 'submit' }).editing);
    // A paused run's turn is already over, so there is nothing to queue
    // behind: the message opens the next turn inside the live process, and
    // the background tasks keep running (the CLI's own prompt behavior).
    if (paused) onInterject('now');
    else if (running && (mode === 'now' || sendMode === 'now')) onInterject('now');
    else if (running) onInterject('queue');
    else onSend();
  };

  /**
   * Keys the editor must not see while a palette is open, and the desktop
   * Enter that sends. Capture runs before Lexical's own key handler, so a
   * handled key never reaches the caret.
   */
  const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const composing = event.nativeEvent.isComposing;
    if (mentionOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (mentionItems.length === 0) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setMentionIndex((mentionActiveIndex + step + mentionItems.length) % mentionItems.length);
        return;
      }
      if (event.key === 'Tab' && !event.shiftKey && !composing) {
        // Tab on a folder browses into it; the literal `@folder/` stays in the
        // draft so the path is visible and editable like any other query.
        const active = mentionItems[mentionActiveIndex];
        if (active?.kind === 'file' && active.file.kind === 'dir') {
          event.preventDefault();
          event.stopPropagation();
          drillMention(active.file.path);
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !composing) {
        // Never send the half-typed `@query` while its candidates are loading.
        event.preventDefault();
        event.stopPropagation();
        const picked = mentionItems[mentionActiveIndex];
        if (picked) pickMention(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissMention();
        return;
      }
    }
    if (slashMatches.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setSlashIndex((index) => (index + 1) % slashMatches.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setSlashIndex((index) => (index - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (event.key === 'Tab' && !event.shiftKey && !composing) {
        // Tab accepts the highlighted command, the same key that drills into a
        // folder in the `@` palette.
        const command = slashMatches[slashIndex] ?? slashMatches[0];
        if (command) {
          event.preventDefault();
          event.stopPropagation();
          pickSlash(command);
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !composing) {
        event.preventDefault();
        event.stopPropagation();
        const command = slashMatches[slashIndex] ?? slashMatches[0];
        if (command) pickSlash(command);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissSlash();
        return;
      }
    }
    if (event.key !== 'Enter' || composing) return;
    if (event.shiftKey) return;
    if (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    event.stopPropagation();
    // Ctrl/Cmd+Enter is Claude Code's "send now": the running request is cut
    // and this message opens the next turn at once. Plain Enter holds the
    // message in the queue until the running turn finishes.
    submit(event.ctrlKey || event.metaKey ? 'now' : 'queue');
  };

  const acceptPastedImages = (files: File[]) => {
    void uploadFiles(files);
    return true;
  };

  return (
    <div
      ref={boxRef}
      className={`composer-box ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(event) => {
        const types = event.dataTransfer.types;
        if (types.includes('Files')) {
          event.preventDefault();
          setDragOver(true);
          return;
        }
        if (!types.includes(SESSION_DRAG_MIME)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const session = readSessionDrag(event.dataTransfer);
        if (session) {
          acceptDroppedSession(session);
          return;
        }
        acceptDroppedFiles(event.dataTransfer);
      }}
    >
      <QueuePanel
        queue={queue}
        running={running}
        onStop={onStop}
        onEditQueue={onEditQueue}
        onRemoveQueue={onRemoveQueue}
        onSendQueueNow={onSendQueueNow}
        onResumeQueue={onResumeQueue}
      />

      {(images.length > 0 || uploading > 0) && (
        <div className="attachment-strip">
          {images.map((image, index) => {
            const sources = images.map((entry) => imageUrl(entry));
            const key = imageKeys[index] ?? `${image.id}:${index}`;
            const entering = enteringKeys.has(key);
            return (
              <div
                className={`image-chip${entering ? ' is-entering' : ''}`}
                key={key}
                onAnimationEnd={(event) => {
                  if (event.animationName === ENTER_ANIMATION_NAME) dropEnteringKey(key);
                }}
              >
                <button
                  className="image-preview-btn"
                  onClick={() => onPreviewImage(sources, index, image.name)}
                  aria-label={image.name || t`预览图片`}
                >
                  <img src={imageUrl(image)} alt={image.name || t`图片 ${index + 1}`} />
                </button>
                <button
                  className="image-remove"
                  onClick={(event) => removeChipImage(event, key)}
                  aria-label={t`移除图片`}
                >
                  <XIcon size={11} />
                </button>
              </div>
            );
          })}
          {uploading > 0 && (
            <div className="image-chip uploading">
              <span className="spinner dark" />
            </div>
          )}
        </div>
      )}

      {slashMatches.length > 0 && (
        <SlashPalette
          entries={slashMatches}
          activeIndex={slashIndex}
          onPick={pickSlash}
          onHover={hoverArmed ? setSlashIndex : undefined}
          anchor={boxRef.current}
        />
      )}

      {mentionOpen && (
        <PopoverLayer
          anchor={boxRef.current}
          placement="top-start"
          matchAnchorWidth
          maxHeight={292}
          className="mention-panel hm-scroll-auto"
          role="listbox"
          aria-label={t`引用`}
        >
          {mentionListing !== null && (
            <nav className="mention-crumbs" aria-label={t`当前位置`}>
              <button
                type="button"
                className="mention-crumb"
                onMouseDown={(event) => {
                  event.preventDefault();
                  editorRef.current?.resetMention();
                  setMentionIndex(0);
                }}
              >
                {projectLabel(cwd ?? '')}
              </button>
              {mentionCrumbs.map((segment, index) => {
                const segmentPath = mentionCrumbs.slice(0, index + 1).join('/');
                const current = index === mentionCrumbs.length - 1;
                return (
                  <Fragment key={segmentPath}>
                    <ChevronRight className="mention-crumb-sep" size={12} aria-hidden="true" />
                    <button
                      type="button"
                      className={`mention-crumb ${current ? 'current' : ''}`}
                      aria-current={current ? 'location' : undefined}
                      disabled={current}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        if (!current) drillMention(segmentPath);
                      }}
                    >
                      {segment}
                    </button>
                  </Fragment>
                );
              })}
            </nav>
          )}
          {mentionEmpty && (
            <div className="mention-empty">
              <div className="mention-empty-title">{t`文件和会话`}</div>
              <div className="mention-empty-hint">{t`输入内容以搜索文件或会话`}</div>
            </div>
          )}
          {mentionListing === null && mentionSessions.length > 0 && (
            <div className="menu-head">
              <MessageIcon size={14} />
              {mentionEmpty ? t`最近会话` : t`会话`}
            </div>
          )}
          {mentionSessions.map((session, index) => (
            <PaletteRow
              key={session.id}
              active={index === mentionActiveIndex}
              name={session.title}
              detail={projectLabel(session.projectPath)}
              onHover={
                hoverArmed
                  ? () => {
                      if (index !== mentionActiveIndex) setMentionIndex(index);
                    }
                  : undefined
              }
              onPick={() => pickMention({ kind: 'session', session })}
            />
          ))}
          {!mentionEmpty && (mentionFileResults.length > 0 || mentionLoading) && (
            <div className="menu-head">
              {t`文件与文件夹`}
              {mentionLoading && <span className="spinner dark" />}
            </div>
          )}
          {mentionFileResults.map((file, index) => {
            const itemIndex = mentionSessions.length + index;
            return (
              <PaletteRow
                key={file.path}
                active={itemIndex === mentionActiveIndex}
                icon={
                  file.kind === 'dir' ? (
                    <FolderIcon size={14} aria-hidden="true" />
                  ) : (
                    <FileIcon size={14} aria-hidden="true" />
                  )
                }
                name={`${file.name}${file.kind === 'dir' ? '/' : ''}`}
                mono
                detail={file.dir || undefined}
                hint={
                  file.kind === 'dir' ? (
                    <>
                      {t`进入目录`}
                      <kbd className="hm-kbd">Tab</kbd>
                    </>
                  ) : undefined
                }
                action={
                  file.kind === 'dir' ? (
                    <span
                      role="button"
                      tabIndex={-1}
                      aria-label={t`进入目录`}
                      className="menu-row-action"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        drillMention(file.path);
                      }}
                    >
                      <ChevronRight size={12} aria-hidden="true" />
                    </span>
                  ) : undefined
                }
                onHover={
                  hoverArmed
                    ? () => {
                        if (itemIndex !== mentionActiveIndex) setMentionIndex(itemIndex);
                      }
                    : undefined
                }
                onPick={() => pickMention({ kind: 'file', file })}
              />
            );
          })}
        </PopoverLayer>
      )}

      <div
        className="composer-input-wrap"
        onKeyDownCapture={handleEditorKeyDown}
        onMouseDown={(event) => {
          /* The wrapped placeholder can be taller than the 38px editor, so a
               click below the last line lands on the wrap; keep typing going. */
          if (event.target === event.currentTarget) {
            event.preventDefault();
            editorRef.current?.focus();
          }
        }}
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          if (!mentionOpen) return;
          setMentionQuery(null);
          editorRef.current?.closeMention();
        }}
      >
        <ComposerEditor
          ref={editorRef}
          value={text}
          onChange={changeText}
          textRequest={editorTextRequest}
          onMention={(next) => setMentionQuery(next?.query ?? null)}
          onPasteImages={acceptPastedImages}
          ariaLabel={t`消息输入框`}
          placeholder={
            <span className="composer-placeholder" aria-hidden="true">
              {placeholder}
            </span>
          }
          disabled={disabled}
          focusRequest={focusRequest}
          commandCatalog={commandEntries}
        />
      </div>

      <div className="composer-bar">
        <div className="composer-left">
          <div className="composer-menu" ref={plusRef}>
            <Tip text={t`添加`} side="top">
              <button
                className={`composer-pill composer-plus ${plusOpen ? 'active' : ''}`}
                onClick={() => setPlusOpen((open) => !open)}
                aria-label={t`更多操作`}
                aria-haspopup="menu"
                aria-expanded={plusOpen}
                disabled={disabled}
              >
                <PlusIcon size={15} />
              </button>
            </Tip>
            {plusOpen && (
              <PopoverLayer
                anchor={plusRef.current}
                placement="top-start"
                gap={8}
                maxWidth={288}
                className="composer-popover plus-menu"
                role="menu"
              >
                <button
                  role="menuitem"
                  className="popover-row"
                  onClick={() => {
                    setPlusOpen(false);
                    fileRef.current?.click();
                  }}
                >
                  <ImageIcon size={14} />
                  <span>{t`添加图片`}</span>
                </button>
                <button
                  role="menuitem"
                  className="popover-row"
                  onClick={() => {
                    setPlusOpen(false);
                    if (slashEntries(commands, skills).length === 0) {
                      onToast(t`当前没有可用命令`);
                      editorRef.current?.focus();
                      return;
                    }
                    /* Images do not block a command: typing `/` keeps them. */
                    if (text.trim().length > 0 || !editorRef.current?.insertCommandTrigger()) {
                      onToast(t`清空输入后使用命令`);
                      editorRef.current?.focus();
                    }
                  }}
                >
                  <TerminalIcon size={14} />
                  <span>{t`命令与技能`}</span>
                </button>
                <button
                  role="menuitem"
                  className="popover-row"
                  onClick={() => {
                    setPlusOpen(false);
                    editorRef.current?.insertMentionTrigger();
                  }}
                >
                  <FileSearchIcon size={14} />
                  <span>{t`引用文件或会话`}</span>
                </button>
                <div className="popover-sep" />
                {/* Flat actions: a goal is a native
                      `/goal` Stop hook and plan is a permission mode, so they
                      are two independent switches rather than one "mode" pick.
                      The rows carry no description column. */}
                {canGoal && (
                  <button
                    role="menuitem"
                    className="popover-row"
                    onClick={() => {
                      setPlusOpen(false);
                      if (goal?.active) startGoal(goal.condition);
                      else startGoal();
                    }}
                  >
                    <TargetIcon size={14} />
                    <span>{goal?.active ? t`编辑目标` : t`新建目标`}</span>
                  </button>
                )}
                <button
                  role="menuitemcheckbox"
                  aria-checked={chatMode === 'plan'}
                  className={`popover-row ${chatMode === 'plan' ? 'selected' : ''}`}
                  onClick={() => {
                    setPlusOpen(false);
                    onTogglePlan();
                  }}
                >
                  <ClipboardListIcon size={14} />
                  <span>{t`计划模式`}</span>
                  {chatMode === 'plan' && <CheckIcon size={13} className="menu-check" />}
                </button>
              </PopoverLayer>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              void uploadFiles(files);
            }}
          />
          {chatMode === 'plan' && (
            <div className="composer-menu plan-menu">
              <Tip text={t`退出计划模式`} side="top">
                <button className="composer-pill plan-chip" onClick={onExitPlan} aria-label={t`退出计划模式`}>
                  <ClipboardListIcon size={14} className="plan-glyph" />
                  <XIcon size={14} className="plan-exit-glyph" />
                  <span className="permission-label">{t`计划`}</span>
                </button>
              </Tip>
            </div>
          )}
          {/* Plan mode owns the mode slot (as in the CLI footer), so the
                permission chip would contradict it until it is left. */}
          {chatMode !== 'plan' && (
            <div className="composer-menu permission-menu" ref={permissionRef}>
              <Tip text={t`更改权限`} side="top">
                <button
                  className={`composer-pill permission-chip ${permissionOpen ? 'active' : ''}`}
                  onClick={() => setPermissionOpen((open) => !open)}
                  /* The label is hidden in narrow bars; keep the button named. */
                  aria-label={permission?.label ?? t`权限`}
                  aria-haspopup="menu"
                  aria-expanded={permissionOpen}
                >
                  {permission?.icon}
                  <span className="permission-label">{permission?.label ?? t`权限`}</span>
                </button>
              </Tip>
              {permissionOpen && (
                <PopoverLayer
                  anchor={permissionRef.current}
                  placement="top-start"
                  maxWidth={278}
                  className="composer-popover permission-popover"
                  role="menu"
                >
                  {permissionOptions.map((option) => (
                    <Fragment key={option.value}>
                      {option.dividerBefore && <div className="popover-sep" role="separator" />}
                      <button
                        className={`popover-row ${permissionMode === option.value ? 'selected' : ''}`}
                        role="menuitem"
                        onClick={() => {
                          setPermissionOpen(false);
                          onPermissionModeChange(option.value);
                        }}
                      >
                        <span className="popover-icon">{option.icon}</span>
                        <span className="popover-body">
                          <span className="popover-title">{option.label}</span>
                          <span className="popover-desc">{option.hint}</span>
                        </span>
                        {permissionMode === option.value && <CheckIcon size={13} className="menu-check" />}
                      </button>
                    </Fragment>
                  ))}
                </PopoverLayer>
              )}
            </div>
          )}
        </div>

        <div className="composer-right">
          {!draft && canCompact && <ContextRing usage={context} onCompact={onCompact} />}
          <ModelSelector
            models={models}
            loading={modelsLoading}
            value={selectedModel}
            effective={effectiveModel}
            effort={selectedEffort}
            refreshing={refreshingModels}
            prompt={prompt}
            promptUnrecorded={promptUnrecorded}
            modelsError={modelsError}
            backend={backend}
            backends={backends}
            draftBackend={draftBackend}
            onSelectBackend={onSelectBackend}
            pinnedBackends={pinnedBackends}
            onTogglePinnedBackend={onTogglePinnedBackend}
            created={created}
            prompts={prompts}
            promptLocked={promptLocked}
            onPromptChange={onPromptChange}
            onManagePrompts={onManagePrompts}
            onToast={onToast}
            onChange={onModelChange}
            onEffortChange={onEffortChange}
            fastMode={selectedFastMode}
            observedFastMode={observedFastMode}
            onFastModeChange={onFastModeChange}
            ultracode={selectedUltracode}
            observedUltracode={observedUltracode}
            observedUltracodeAvailable={observedUltracodeAvailable}
            onUltracodeChange={onUltracodeChange}
            onRefresh={onRefreshModels}
          />
          {stopPhase !== 'hidden' && (
            <Tip key="stop" text={t`停止当前运行`} side="top">
              <button
                ref={stopRef}
                className={`send-btn stop${stopPhase === 'leaving' ? ' is-leaving' : ''}`}
                onClick={() => {
                  if (stopPhase !== 'leaving') onStop();
                }}
                aria-disabled={stopPhase === 'leaving' ? true : undefined}
                aria-hidden={stopPhase === 'leaving' ? true : undefined}
                aria-label={t`停止运行`}
                tabIndex={stopPhase === 'leaving' ? -1 : undefined}
              >
                <span className="stop-glyph" />
              </button>
            </Tip>
          )}
          {(running ? hasContent : true) && (
            <Tip
              key="send"
              text={
                running ? (sendNowInLoop ? t`立即发送（目标循环中）` : t`排队发送（Ctrl+Enter 立即发送）`) : t`发送`
              }
              side="top"
            >
              <button
                className="send-btn"
                onClick={
                  canSend ? (running ? () => submit(sendNowInLoop ? 'now' : 'queue') : () => submit()) : undefined
                }
                // A native disabled prop makes Tip swap in its disabled wrapper
                // and remount this button; the upload spinner lives inside it.
                aria-disabled={!canSend ? true : undefined}
                tabIndex={!canSend ? -1 : undefined}
                aria-label={running ? (sendNowInLoop ? t`立即发送` : t`排队发送`) : t`发送`}
              >
                <span className={`send-glyph${uploading > 0 ? ' is-uploading' : ''}`} aria-hidden>
                  <ArrowUpIcon size={15} />
                  <span className="spinner" />
                </span>
              </button>
            </Tip>
          )}
        </div>
      </div>

      {dragOver && (
        <div className="composer-drop">
          <PaperclipIcon size={16} />
          {t`松开以添加图片。其他文件会插入 @引用`}
        </div>
      )}
    </div>
  );
}

import type { ShortcutBinding, ShortcutOverrides } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { i18n } from '@lingui/core';

/**
 * The single source of truth for application keyboard shortcuts.
 *
 * Pure constants and functions: no React, no DOM. Matching is based on
 * `KeyboardEvent.code` (the physical key), so a binding means the same thing
 * on QWERTY, AZERTY and Dvorak. `key` is only a display fallback for layouts
 * where the code has no friendly name.
 *
 * User rebinds live in Hermit preferences (`shortcuts`), not in localStorage:
 * every connected client (desktop, phone, second browser) sees the same keys.
 */

export type ShortcutPlatform = 'darwin' | 'win32' | 'linux';
type ShortcutScope = 'app' | 'composer';

/** `KeyboardEvent.code` of the backtick key. */
const BACKQUOTE_CODE = 'Backquote';

export const SHORTCUT_IDS = [
  'new-chat',
  'new-window',
  'new-window-session',
  'search-conversations',
  'find-in-conversation',
  'find-next',
  'find-previous',
  'archive-session',
  'rename-session',
  'pin-session',
  'mark-session-unread',
  'delete-session',
  'previous-session',
  'next-session',
  'history-back',
  'history-forward',
  'next-pending-session',
  'toggle-activity-view',
  'toggle-sidebar',
  'toggle-right',
  'toggle-right-maximize',
  'open-terminal',
  'toggle-terminal',
  'open-files',
  'open-changes',
  'open-tasks',
  'open-settings',
  'shortcut-help',
  'focus-composer',
  'switch-session-1',
  'switch-session-2',
  'switch-session-3',
  'switch-session-4',
  'switch-session-5',
  'switch-session-6',
  'switch-session-7',
  'switch-session-8',
  'switch-session-9',
] as const;

export type ShortcutId = (typeof SHORTCUT_IDS)[number];

/** Slots 1–9 switch to the Nth conversation in sidebar order. */
export const SESSION_SLOT_IDS = SHORTCUT_IDS.filter((id) => id.startsWith('switch-session-')) as ShortcutId[];

export interface ShortcutDefinition {
  id: ShortcutId;
  scope: ShortcutScope;
  label: string;
  description: string;
  /** Settings page group heading. */
  group: 'conversation' | 'panels' | 'system' | 'input';
  rebindable: boolean;
  /** Active, but not listed in settings (the nine session slots). */
  hiddenInSettings?: boolean;
  /**
   * Defaults step aside when another shortcut has a user binding on the same
   * combo. Only batch convenience slots use this; a hidden slot the user
   * cannot see must never silently swallow a key they bound on purpose.
   */
  yieldsToUserBindings?: boolean;
  /** `undefined` = every platform. */
  platforms?: readonly ShortcutPlatform[];
  getDefaultCombo(platform: ShortcutPlatform): ShortcutCombo;
}

export interface ShortcutCombo {
  code: string;
  key?: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

type Modifiers = Partial<Pick<ShortcutCombo, 'meta' | 'ctrl' | 'alt' | 'shift'>>;

function combo(code: string, modifiers: Modifiers = {}): ShortcutCombo {
  return {
    code,
    meta: Boolean(modifiers.meta),
    ctrl: Boolean(modifiers.ctrl),
    alt: Boolean(modifiers.alt),
    shift: Boolean(modifiers.shift),
  };
}

/** `mod` is ⌘ on macOS and Ctrl everywhere else. */
function mod(code: string, platform: ShortcutPlatform, extra: Modifiers = {}): ShortcutCombo {
  return platform === 'darwin' ? combo(code, { ...extra, meta: true }) : combo(code, { ...extra, ctrl: true });
}

/**
 * The secondary number row: ⌃1–9 on macOS, Alt+1–9 elsewhere. It always
 * drives the surface the primary row does not (chats vs. workbench tabs).
 */
export function secondaryNumberCombo(index: number, platform: ShortcutPlatform): ShortcutCombo {
  return platform === 'darwin' ? combo(`Digit${index}`, { ctrl: true }) : combo(`Digit${index}`, { alt: true });
}

/** Display form for the secondary row, e.g. `⌃1–9` or `Alt+1–9`. */
export function secondaryNumberLabel(platform: ShortcutPlatform): string {
  return platform === 'darwin' ? '⌃1–9' : 'Alt+1–9';
}

/** Display form for the primary row, e.g. `⌘1–9` or `Ctrl+1–9`. */
export function primaryNumberLabel(platform: ShortcutPlatform): string {
  return platform === 'darwin' ? '⌘1–9' : 'Ctrl+1–9';
}

/** Groups shown in both the shortcut sheet and the settings page. */
export function shortcutGroups(withHints = false): { id: ShortcutDefinition['group']; label: string; hint?: string }[] {
  return [
    { id: 'conversation', label: t`会话` },
    { id: 'panels', label: t`面板`, ...(withHints ? { hint: t`主侧栏、辅助侧栏、最近活动与终端` } : {}) },
    { id: 'system', label: t`系统` },
    { id: 'input', label: t`输入` },
  ];
}

function buildSessionSlotDefinitions(): ShortcutDefinition[] {
  return SESSION_SLOT_IDS.map(
    (id, index): ShortcutDefinition => ({
      id,
      scope: 'app',
      label: t`切换到第 ${index + 1} 个会话`,
      description: t`按侧栏顺序跳转，置顶会话排在最前`,
      group: 'conversation',
      rebindable: true,
      hiddenInSettings: true,
      yieldsToUserBindings: true,
      getDefaultCombo: (platform) => mod(`Digit${index + 1}`, platform),
    }),
  );
}

let SESSION_SLOT_DEFINITIONS = buildSessionSlotDefinitions();

function buildShortcutDefinitions(): readonly ShortcutDefinition[] {
  return [
    {
      id: 'new-chat',
      scope: 'app',
      label: t`新会话`,
      description: t`在当前项目里开始一个新会话`,
      group: 'conversation',
      rebindable: true,
      // Both keys are bound; the second one is kept so a user
      // coming from another app finds the same pair.
      getDefaultCombo: (platform) => mod('KeyN', platform),
    },
    {
      id: 'new-window',
      scope: 'app',
      label: t`新建窗口`,
      description: t`打开一个新窗口并进入新会话页面`,
      group: 'system',
      rebindable: true,
      // Chrome keeps Cmd/Ctrl+Shift+N for incognito in a plain browser; the
      // desktop shell receives it, and the session menu is the reliable entry.
      getDefaultCombo: (platform) => mod('KeyN', platform, { shift: true }),
    },
    {
      id: 'new-window-session',
      scope: 'app',
      label: t`在新窗口打开会话`,
      description: t`把当前会话复制到一个新窗口，原窗口保持不动`,
      group: 'conversation',
      rebindable: true,
      // ⌥⌘N sits next to ⌘N (new chat) and ⇧⌘N (new window); the browser and
      // the OS leave it alone.
      getDefaultCombo: (platform) => mod('KeyN', platform, { alt: true }),
    },
    {
      id: 'search-conversations',
      scope: 'app',
      label: t`全局搜索会话`,
      description: t`搜索所有会话的标题和对话内容`,
      group: 'conversation',
      rebindable: true,
      // The command palette key on every desktop app Hermit takes cues from.
      getDefaultCombo: (platform) => mod('KeyK', platform),
    },
    {
      id: 'find-in-conversation',
      scope: 'app',
      label: t`在对话中查找`,
      description: t`在当前对话里查找，Enter 跳到下一个`,
      group: 'conversation',
      rebindable: true,
      // The browser's find key; the page handles it instead of the native bar.
      getDefaultCombo: (platform) => mod('KeyF', platform),
    },
    {
      id: 'find-next',
      scope: 'app',
      label: t`查找下一个`,
      description: t`查找栏打开时，跳到下一个匹配`,
      group: 'conversation',
      rebindable: true,
      // Windows/Linux already give Ctrl+Shift+G to the changes panel; F3 is the
      // cross-platform find-next key editors use there.
      getDefaultCombo: (platform) => (platform === 'darwin' ? mod('KeyG', platform) : combo('F3')),
    },
    {
      id: 'find-previous',
      scope: 'app',
      label: t`查找上一个`,
      description: t`查找栏打开时，跳到上一个匹配`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) =>
        platform === 'darwin' ? mod('KeyG', platform, { shift: true }) : combo('F3', { shift: true }),
    },
    {
      id: 'archive-session',
      scope: 'app',
      label: t`归档会话`,
      description: t`归档当前会话，可以在设置里恢复`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyA', platform, { shift: true }),
    },
    {
      id: 'rename-session',
      scope: 'app',
      label: t`重命名会话`,
      description: t`重命名当前会话`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyR', platform, { alt: true }),
    },
    {
      id: 'pin-session',
      scope: 'app',
      label: t`置顶会话`,
      description: t`置顶或取消置顶当前会话`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyP', platform, { alt: true }),
    },
    {
      id: 'mark-session-unread',
      scope: 'app',
      label: t`标记为未读`,
      description: t`把当前会话标记为未读`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyU', platform, { shift: true }),
    },
    {
      id: 'delete-session',
      scope: 'app',
      label: t`删除会话`,
      description: t`删除当前会话及其记录，需要确认`,
      group: 'conversation',
      rebindable: true,
      // ⌘⇧Delete is the conventional key. On Windows/Linux Ctrl+Shift+Delete belongs
      // to the browser (clear browsing data), so the default moves to
      // Ctrl+Shift+Backspace, which the page can actually receive.
      getDefaultCombo: (platform) =>
        platform === 'darwin'
          ? mod('Delete', platform, { shift: true })
          : combo('Backspace', { ctrl: true, shift: true }),
    },
    {
      id: 'previous-session',
      scope: 'app',
      label: t`上一个会话`,
      description: t`按侧栏顺序跳到上一个会话`,
      group: 'conversation',
      rebindable: true,
      // ⌘⇧[ is Chrome's previous-tab key; the arrows stay with the app.
      getDefaultCombo: (platform) => mod('ArrowUp', platform, { shift: true }),
    },
    {
      id: 'next-session',
      scope: 'app',
      label: t`下一个会话`,
      description: t`按侧栏顺序跳到下一个会话`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('ArrowDown', platform, { shift: true }),
    },
    {
      id: 'history-back',
      scope: 'app',
      label: t`后退`,
      description: t`回到当前标签页上一个打开过的会话`,
      group: 'conversation',
      rebindable: true,
      // The browser's own back key. The mouse's side button is a separate
      // physical path and needs no binding.
      getDefaultCombo: (platform) => mod('BracketLeft', platform),
    },
    {
      id: 'history-forward',
      scope: 'app',
      label: t`前进`,
      description: t`回到当前标签页下一个打开过的会话`,
      group: 'conversation',
      rebindable: true,
      getDefaultCombo: (platform) => mod('BracketRight', platform),
    },
    {
      id: 'next-pending-session',
      scope: 'app',
      label: t`下一个待处理会话`,
      description: t`切换到下一个等待允许或回答的会话`,
      group: 'conversation',
      rebindable: true,
      // ⌥⌘A belongs to the activity-view toggle; G keeps the key next to the
      // find family without taking a browser shortcut.
      getDefaultCombo: (platform) => mod('KeyG', platform, { alt: true }),
    },
    {
      id: 'toggle-activity-view',
      scope: 'app',
      label: t`最近活动视图`,
      description: t`在项目视图与最近活动之间切换`,
      group: 'panels',
      rebindable: true,
      // ⌥⌘A is free in Chrome and Safari; Electron's menu deliberately carries
      // no accelerators, so the renderer owns this key.
      getDefaultCombo: (platform) => mod('KeyA', platform, { alt: true }),
    },
    {
      id: 'toggle-sidebar',
      scope: 'app',
      label: t`主侧栏`,
      description: t`收起或展开左侧项目与会话列表`,
      group: 'panels',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyB', platform),
    },
    {
      id: 'toggle-right',
      scope: 'app',
      label: t`辅助侧栏`,
      description: t`收起或展开辅助侧栏`,
      group: 'panels',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyB', platform, { alt: true }),
    },
    {
      id: 'toggle-right-maximize',
      scope: 'app',
      label: t`辅助侧栏全屏`,
      description: t`把辅助侧栏铺满窗口，再按一次回到分栏`,
      group: 'panels',
      rebindable: true,
      // ⌃⌘F and F11 are the conventional full-screen keys but belong to the
      // OS and the browser; ⇧⌘F is free in Chrome, Safari and the app menu.
      getDefaultCombo: (platform) => mod('KeyF', platform, { shift: true }),
    },
    {
      id: 'open-terminal',
      scope: 'app',
      label: t`辅助侧栏终端`,
      description: t`在辅助侧栏打开并选中终端标签`,
      group: 'panels',
      rebindable: true,
      // Ctrl+` opens the sidebar terminal, the same key editors use for their
      // own terminal panel.
      getDefaultCombo: () => combo(BACKQUOTE_CODE, { ctrl: true }),
    },
    {
      id: 'toggle-terminal',
      scope: 'app',
      label: t`底部终端`,
      description: t`打开或收起底部终端面板`,
      group: 'panels',
      rebindable: true,
      // ⌘J toggles the bottom panel.
      getDefaultCombo: (platform) => mod('KeyJ', platform),
    },
    {
      id: 'open-files',
      scope: 'app',
      label: t`文件面板`,
      description: t`在辅助侧栏打开项目文件`,
      group: 'panels',
      rebindable: true,
      getDefaultCombo: (platform) => mod('KeyE', platform, { shift: true }),
    },
    {
      id: 'open-changes',
      scope: 'app',
      label: t`变更面板`,
      description: t`在辅助侧栏查看 Git 变更`,
      group: 'panels',
      rebindable: true,
      // The review tab uses a literal Ctrl on every platform.
      getDefaultCombo: () => combo('KeyG', { ctrl: true, shift: true }),
    },
    {
      id: 'open-tasks',
      scope: 'app',
      label: t`后台任务面板`,
      description: t`在辅助侧栏查看子代理和后台任务`,
      group: 'panels',
      rebindable: true,
      // ⌘⌥T on macOS; Ctrl+Alt+T elsewhere stays clear of the browser's
      // Cmd/Ctrl+T and the terminal's Ctrl+`.
      getDefaultCombo: (platform) => mod('KeyT', platform, { alt: true }),
    },
    {
      id: 'open-settings',
      scope: 'app',
      label: t`设置`,
      description: t`打开设置，再按一次回到会话`,
      group: 'system',
      rebindable: true,
      getDefaultCombo: (platform) => mod('Comma', platform),
    },
    {
      id: 'shortcut-help',
      scope: 'app',
      label: t`快捷键速查`,
      description: t`查看全部快捷键与当前绑定`,
      group: 'system',
      rebindable: true,
      getDefaultCombo: (platform) => mod('Slash', platform),
    },
    {
      id: 'focus-composer',
      scope: 'app',
      label: t`聚焦输入框`,
      description: t`把光标放回输入框`,
      group: 'input',
      rebindable: true,
      // The default is ⌥L; ⌘L stays with the address bar.
      getDefaultCombo: (platform) => mod('KeyL', platform, { alt: true }),
    },
    ...SESSION_SLOT_DEFINITIONS,
  ];
}

export let SHORTCUT_DEFINITIONS = buildShortcutDefinitions();

function buildDefinitionsMap(): Map<ShortcutId, ShortcutDefinition> {
  return new Map(SHORTCUT_DEFINITIONS.map((definition) => [definition.id, definition]));
}

let DEFINITIONS = buildDefinitionsMap();
i18n.on('change', () => {
  SESSION_SLOT_DEFINITIONS = buildSessionSlotDefinitions();
  SHORTCUT_DEFINITIONS = buildShortcutDefinitions();
  DEFINITIONS = buildDefinitionsMap();
});

export function getShortcutDefinition(id: ShortcutId): ShortcutDefinition {
  const definition = DEFINITIONS.get(id);
  if (!definition) throw new Error(`unknown shortcut id: ${id}`);
  return definition;
}

function isShortcutId(value: unknown): value is ShortcutId {
  return typeof value === 'string' && DEFINITIONS.has(value as ShortcutId);
}

function isShortcutAvailable(id: ShortcutId, platform: ShortcutPlatform): boolean {
  const definition = DEFINITIONS.get(id);
  if (!definition) return false;
  if (!definition.platforms) return true;
  return definition.platforms.includes(platform);
}

/* -------------------------------- platform ------------------------------- */

export function detectPlatform(): ShortcutPlatform {
  if (typeof navigator === 'undefined') return 'darwin';
  const ua = navigator.userAgent;
  if (/Macintosh|Mac OS X|iPhone|iPad/.test(ua)) return 'darwin';
  if (/Windows/.test(ua)) return 'win32';
  return 'linux';
}

/* ------------------------------- matching -------------------------------- */

export function combosEqual(a: ShortcutCombo, b: ShortcutCombo): boolean {
  return a.code === b.code && a.meta === b.meta && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift;
}

/**
 * The character a code produces on a US layout, for the keys whose character is
 * not the key itself. Letters are deliberately absent: see `shiftIsLayoutImposed`.
 */
const PUNCTUATION_CHARACTERS: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  [BACKQUOTE_CODE]: '`',
  Minus: '-',
  Equal: '=',
};

function characterForCode(code: string): string | null {
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1] ?? null;
  return PUNCTUATION_CHARACTERS[code] ?? null;
}

/**
 * Some layouts need Shift to type the character a key is named after: on AZERTY
 * the number row is unshifted `&é"'(` and `1` is Shift+`&`, on German `/` is
 * Shift+`7`. A strict `shiftKey` compare would make every digit slot and `⌘/`
 * dead on those keyboards, so a missing Shift is forgiven when the event
 * produced exactly the character the binding names.
 *
 * Letters keep the strict compare: `⌘B` must not fire on `⇧⌘B`, which is a
 * different binding (and on those layouts Shift+letter only changes case).
 */
function shiftIsLayoutImposed(event: Pick<KeyboardEvent, 'key'>, value: ShortcutCombo): boolean {
  if (value.shift) return false;
  const character = characterForCode(value.code);
  return character !== null && event.key === character;
}

export function matchesKeyboardEvent(
  event: Pick<KeyboardEvent, 'code' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  value: ShortcutCombo,
): boolean {
  return (
    event.code === value.code &&
    event.metaKey === value.meta &&
    event.ctrlKey === value.ctrl &&
    event.altKey === value.alt &&
    (event.shiftKey === value.shift || shiftIsLayoutImposed(event, value))
  );
}

export function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  // App shortcuts are global: a composer-scoped key on the same combo would
  // fire twice depending on focus.
  return a === b || a === 'app' || b === 'app';
}

/* ------------------------------ validation ------------------------------- */

const MODIFIER_CODES = new Set([
  'AltLeft',
  'AltRight',
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'ShiftLeft',
  'ShiftRight',
  'Fn',
  'FnLock',
  'CapsLock',
]);

/**
 * Combos the shell owns; binding them would appear to work in the app and not.
 *
 * The list is the app menu's own accelerators plus the OS keys that never reach
 * the page: the renderer dispatches keys itself (menus carry no accelerators of
 * their own), but `editMenu`/`viewMenu` roles and the OS do. Reserving them
 * keeps a rebind from silently doing two things at once — ⌘R would reload the
 * page *and* run the action, ⌘C would copy *and* run the action.
 */
const MAC_RESERVED: ShortcutCombo[] = [
  // App menu: quit / close / minimize / hide / app switcher / Spotlight.
  combo('KeyQ', { meta: true }),
  combo('KeyW', { meta: true }),
  combo('KeyM', { meta: true }),
  combo('KeyH', { meta: true }),
  combo('Tab', { meta: true }),
  combo('Space', { meta: true }),
  // Edit menu roles.
  combo('KeyC', { meta: true }),
  combo('KeyV', { meta: true }),
  combo('KeyV', { meta: true, shift: true }),
  combo('KeyX', { meta: true }),
  combo('KeyA', { meta: true }),
  combo('KeyZ', { meta: true }),
  combo('KeyZ', { meta: true, shift: true }),
  // Hide Others, Help search.
  combo('KeyH', { meta: true, alt: true }),
  combo('Slash', { meta: true, shift: true }),
  // View menu roles.
  combo('KeyR', { meta: true }),
  combo('KeyR', { meta: true, shift: true }),
  combo('KeyI', { meta: true, alt: true }),
  combo('Digit0', { meta: true }),
  combo('Equal', { meta: true }),
  combo('Minus', { meta: true }),
  combo('Equal', { meta: true, shift: true }),
  combo('KeyF', { meta: true, ctrl: true }),
  // macOS cycles app windows with ⌘` (which is why the terminal uses Ctrl+`).
  combo(BACKQUOTE_CODE, { meta: true }),
  combo(BACKQUOTE_CODE, { meta: true, shift: true }),
  // System screenshots and lock screen never reach the page.
  combo('Digit3', { meta: true, shift: true }),
  combo('Digit4', { meta: true, shift: true }),
  combo('Digit5', { meta: true, shift: true }),
  combo('KeyQ', { meta: true, ctrl: true }),
];

const OTHER_RESERVED: ShortcutCombo[] = [
  // OS: close window, window menu, task manager, lock screen.
  combo('F4', { alt: true }),
  combo('Tab', { alt: true }),
  combo('Space', { alt: true }),
  combo('KeyW', { ctrl: true }),
  combo('Escape', { ctrl: true, shift: true }),
  combo('KeyL', { meta: true }),
  // Windows/Super keys never reach the page.
  combo('KeyD', { meta: true }),
  combo('KeyE', { meta: true }),
  combo('KeyI', { meta: true }),
  combo('KeyR', { meta: true }),
  combo('KeyS', { meta: true }),
  combo('KeyV', { meta: true }),
  combo('Digit1', { meta: true }),
  combo('Digit2', { meta: true }),
  combo('Digit3', { meta: true }),
  combo('Digit4', { meta: true }),
  combo('Digit5', { meta: true }),
  combo('Digit6', { meta: true }),
  combo('Digit7', { meta: true }),
  combo('Digit8', { meta: true }),
  combo('Digit9', { meta: true }),
  // Edit menu roles.
  combo('KeyC', { ctrl: true }),
  combo('KeyV', { ctrl: true }),
  combo('KeyV', { ctrl: true, shift: true }),
  combo('KeyX', { ctrl: true }),
  combo('KeyA', { ctrl: true }),
  combo('KeyZ', { ctrl: true }),
  combo('KeyZ', { ctrl: true, shift: true }),
  combo('KeyY', { ctrl: true }),
  // File menu quit on Linux/Windows shells.
  combo('KeyQ', { ctrl: true }),
  // View menu roles.
  combo('KeyR', { ctrl: true }),
  combo('KeyR', { ctrl: true, shift: true }),
  combo('KeyI', { ctrl: true, shift: true }),
  combo('Digit0', { ctrl: true }),
  combo('Equal', { ctrl: true }),
  combo('Minus', { ctrl: true }),
  combo('Equal', { ctrl: true, shift: true }),
  combo('F11', {}),
];

export function isReservedCombo(value: ShortcutCombo, platform: ShortcutPlatform): boolean {
  const reserved = platform === 'darwin' ? MAC_RESERVED : OTHER_RESERVED;
  return reserved.some((item) => combosEqual(item, value));
}

/** Shift-only is allowed for non-printing keys such as Shift+Tab. */
const SHIFT_ONLY_ALLOWED =
  /^(Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F([1-9]|1[0-9]|2[0-4]))$/;

export function isBindableCombo(value: ShortcutCombo, platform: ShortcutPlatform): boolean {
  if (value.meta || value.ctrl || value.alt) return !isReservedCombo(value, platform);
  if (value.shift) {
    return SHIFT_ONLY_ALLOWED.test(value.code) && !isReservedCombo(value, platform);
  }
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(value.code);
}

export function comboFromEvent(event: {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): ShortcutCombo | null {
  if (!event.code || MODIFIER_CODES.has(event.code)) return null;
  return {
    code: event.code,
    ...(event.key && event.key.length <= 32 ? { key: event.key } : {}),
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
  };
}

/* ------------------------------ overrides -------------------------------- */

function normalizeBinding(raw: unknown): ShortcutCombo | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<ShortcutBinding>;
  if (typeof value.code !== 'string' || value.code.length === 0) return null;
  if (MODIFIER_CODES.has(value.code)) return null;
  return {
    code: value.code,
    ...(typeof value.key === 'string' ? { key: value.key } : {}),
    meta: Boolean(value.meta),
    ctrl: Boolean(value.ctrl),
    alt: Boolean(value.alt),
    shift: Boolean(value.shift),
  };
}

/**
 * Drop unknown ids, non-rebindable ids, ids that do not exist on this
 * platform, malformed bindings, and bindings that would shadow an OS key.
 * `null` (explicitly unbound) survives. A later version that removes a
 * shortcut therefore self-heals instead of leaving a dead entry forever.
 *
 * A list is the pre-single-binding shape (one action could carry several
 * keys); it is read as its first valid entry so an old config keeps working.
 */
export function normalizeShortcutOverrides(raw: unknown, platform: ShortcutPlatform): ShortcutOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: ShortcutOverrides = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isShortcutId(id)) continue;
    const definition = getShortcutDefinition(id);
    if (!definition.rebindable) continue;
    if (!isShortcutAvailable(id, platform)) continue;
    if (value === null) {
      result[id] = null;
      continue;
    }
    const list = Array.isArray(value) ? value : [value];
    let binding: ShortcutCombo | null = null;
    for (const item of list) {
      const candidate = normalizeBinding(item);
      if (candidate && isBindableCombo(candidate, platform)) {
        binding = candidate;
        break;
      }
    }
    if (!binding) continue;
    result[id] = binding;
  }
  return result;
}

/** Defaults + overrides. An unbound id maps to `null`. */
export function effectiveShortcuts(
  overrides: ShortcutOverrides,
  platform: ShortcutPlatform,
): Map<ShortcutId, ShortcutCombo | null> {
  const userBindings: { scope: ShortcutScope; combo: ShortcutCombo }[] = [];
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (!isShortcutAvailable(definition.id, platform)) continue;
    const override = overrides[definition.id];
    if (override) userBindings.push({ scope: definition.scope, combo: override });
  }

  const result = new Map<ShortcutId, ShortcutCombo | null>();
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (!isShortcutAvailable(definition.id, platform)) continue;
    const override = overrides[definition.id];
    if (override === null) {
      result.set(definition.id, null);
      continue;
    }
    if (override) {
      result.set(definition.id, override);
      continue;
    }
    let defaultCombo: ShortcutCombo | null = definition.getDefaultCombo(platform);
    if (defaultCombo && definition.yieldsToUserBindings) {
      const shadowed = userBindings.some(
        (binding) => scopesOverlap(definition.scope, binding.scope) && combosEqual(binding.combo, defaultCombo!),
      );
      if (shadowed) defaultCombo = null;
    }
    result.set(definition.id, defaultCombo);
  }
  return result;
}

/**
 * Who already owns `value` if `id` were bound to it? Settings uses this for an
 * inline error before writing. A conflicting table that arrives from disk or
 * an older client still fires only the first matching handler, because each
 * listener stops immediate propagation once it consumes the key.
 */
export function findShortcutConflict(
  id: ShortcutId,
  value: ShortcutCombo,
  overrides: ShortcutOverrides,
  platform: ShortcutPlatform,
): ShortcutId | null {
  const self = getShortcutDefinition(id);
  const effective = effectiveShortcuts(overrides, platform);
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (definition.id === id) continue;
    if (!isShortcutAvailable(definition.id, platform)) continue;
    if (!scopesOverlap(self.scope, definition.scope)) continue;
    // A yielding slot's untouched default is not an owner: the user's new
    // binding makes it step aside instead of reporting a conflict against a
    // row they cannot even see.
    if (definition.yieldsToUserBindings && overrides[definition.id] === undefined) continue;
    const combo = effective.get(definition.id);
    if (combo && combosEqual(combo, value)) return definition.id;
  }
  return null;
}

/* ------------------------------- display --------------------------------- */

const KEY_LABELS: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  [BACKQUOTE_CODE]: '`',
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
};

function keyLabel(value: ShortcutCombo): string {
  const explicit = KEY_LABELS[value.code];
  if (explicit) return explicit;
  const letter = value.code.match(/^Key([A-Z])$/)?.[1];
  if (letter) return letter;
  const digit = value.code.match(/^Digit([0-9])$/)?.[1];
  if (digit) return digit;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(value.code)) return value.code;
  if (value.key && value.key.length === 1 && value.key !== ' ') return value.key.toUpperCase();
  return value.key || value.code;
}

/**
 * macOS renders modifiers as symbols in Apple's canonical order (⌃⌥⇧⌘);
 * other platforms use `Ctrl+Alt+Shift+Meta+Key`.
 */
export function formatCombo(value: ShortcutCombo, platform: ShortcutPlatform): string {
  const label = keyLabel(value);
  if (platform === 'darwin') {
    return [value.ctrl ? '⌃' : '', value.alt ? '⌥' : '', value.shift ? '⇧' : '', value.meta ? '⌘' : '', label].join('');
  }
  const parts: string[] = [];
  if (value.ctrl) parts.push('Ctrl');
  if (value.alt) parts.push('Alt');
  if (value.shift) parts.push('Shift');
  if (value.meta) parts.push('Meta');
  parts.push(label);
  return parts.join('+');
}

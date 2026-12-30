import { Fragment, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Sheet } from './ui/Sheet';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { MenuRow, Submenu, type SubmenuEntry } from './ui/Menu';
import type { AgentBackendInfo, ProjectInfo, SessionSummary } from '@hermit/protocol';
import { useShortcutLabel } from '../shortcuts/useShortcut';
import { canShowFileManagerActions, fileManagerPlatform } from '../desktop';
import { fileManagerActionLabel } from '../utils/file-manager';
import { supportsFeature } from '../utils/backend';
import { projectPaths } from '../utils/projectPaths';
import { buildSessionMenuGroups, type SessionMenuAction } from './sessionMenuGroups';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  DownloadIcon,
  ExternalIcon,
  EyeIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LayersIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from './Icons';
import { t } from '@lingui/core/macro';

export interface SectionMenuItem {
  id: string;
  name: string;
}

interface Props {
  session: SessionSummary;
  /** Registered runtimes; the menu offers only features their owner declares. */
  backends: AgentBackendInfo[] | null;
  x: number;
  y: number;
  /** `x` is the anchor's right edge; the menu grows leftwards. */
  alignRight?: boolean;
  /**
   * Phones present the same actions as a bottom sheet: the floating popover is
   * cramped beside a finger, and a sheet is the platform-native shape. The
   * action list is shared; only the container and row rhythm change.
   */
  sheet?: boolean;
  onClose: () => void;
  /** Only the phone conversation page offers this; desktop keeps its title-bar button. */
  onFind?: () => void;
  onRename: () => void;
  onCopyId: () => void;
  /** Shows the session's jsonl in the desktop shell's file manager. */
  onRevealFile?: () => void;
  onOpenInNewWindow: () => void;
  onFork: () => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  onTogglePin: () => void;
  onToggleUnread?: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
  /** Phone sheet: reorder a row without HTML5 drag. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  /** `移至分区`: every section, plus creation; current membership drives remove. */
  sectionTargets?: readonly SectionMenuItem[];
  currentSectionId?: string;
  currentSectionName?: string;
  onMoveToSection?: (sectionId: string) => void;
  onRemoveFromSection?: () => void;
  onCreateSection?: () => void;
  /** Sidebar projects a runtime with native relocation can move the session to. */
  relocateProjects?: readonly ProjectInfo[];
  onRelocate?: (projectPath: string) => void;
}

interface ActionsProps {
  session: SessionSummary;
  backends: AgentBackendInfo[] | null;
  sheet: boolean;
  onFind?: () => void;
  onRename: () => void;
  onCopyId: () => void;
  /** Shows the session's jsonl in the desktop shell's file manager. */
  onRevealFile?: () => void;
  onOpenInNewWindow: () => void;
  onFork: () => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  onTogglePin: () => void;
  onToggleUnread?: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  sectionTargets?: readonly SectionMenuItem[];
  currentSectionId?: string;
  currentSectionName?: string;
  onMoveToSection?: (sectionId: string) => void;
  onRemoveFromSection?: () => void;
  onCreateSection?: () => void;
  relocateProjects?: readonly ProjectInfo[];
  onRelocate?: (projectPath: string) => void;
}

/**
 * The one action list behind both presentations. Group membership and order
 * come from `buildSessionMenuGroups`; this component only supplies a row for
 * each action and skips the ones a surface cannot offer. A nested 移至 flyout
 * is a pointer affordance, so the phone sheet flattens it under a group label.
 */
function SessionActions({
  session,
  backends,
  sheet,
  onFind,
  onRename,
  onCopyId,
  onRevealFile,
  onOpenInNewWindow,
  onFork,
  onExportMarkdown,
  onExportHtml,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onDelete,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
  sectionTargets,
  currentSectionId,
  currentSectionName,
  onMoveToSection,
  onRemoveFromSection,
  onCreateSection,
  relocateProjects,
  onRelocate,
}: ActionsProps) {
  const renameKey = useShortcutLabel('rename-session');
  const pinKey = useShortcutLabel('pin-session');
  const archiveKey = useShortcutLabel('archive-session');
  const deleteKey = useShortcutLabel('delete-session');
  const unreadKey = useShortcutLabel('mark-session-unread');
  const findKey = useShortcutLabel('find-in-conversation');
  const newWindowKey = useShortcutLabel('new-window-session');
  const iconSize = sheet ? 18 : 14;
  const shortcut = (key: string) => (sheet ? undefined : key);
  const showFileManager = canShowFileManagerActions();
  const platform = fileManagerPlatform();

  const projectEntries: SubmenuEntry[] = [];
  const canRelocate = supportsFeature(backends, session.backend, 'relocate');
  if (canRelocate && onRelocate && relocateProjects) {
    const currentProject = relocateProjects.find(
      (project) => project.path === session.projectPath || projectPaths(project).includes(session.projectPath),
    );
    for (const project of relocateProjects) {
      if (project.exists === false || project === currentProject) continue;
      projectEntries.push({
        key: `project:${project.path}`,
        icon: <FolderIcon size={iconSize} />,
        label: project.name,
        onSelect: () => onRelocate(project.path),
      });
    }
  }

  const sectionEntries: SubmenuEntry[] = [];
  if (onMoveToSection && onCreateSection) {
    for (const section of sectionTargets ?? []) {
      sectionEntries.push({
        key: `section:${section.id}`,
        icon: <LayersIcon size={iconSize} />,
        label: section.name,
        checked: section.id === currentSectionId,
        onSelect: () => onMoveToSection(section.id),
      });
    }
    if (currentSectionName && onRemoveFromSection) {
      sectionEntries.push({
        key: 'remove-section',
        icon: <XIcon size={iconSize} />,
        label: t`从“${currentSectionName}”中移除`,
        onSelect: onRemoveFromSection,
      });
    }
    sectionEntries.push({
      key: 'create-section',
      icon: <PlusIcon size={iconSize} />,
      label: t`新建分区…`,
      separatorBefore: sectionEntries.length > 0,
      onSelect: onCreateSection,
    });
  }

  const flatEntries = (label: string, entries: readonly SubmenuEntry[]) => (
    <div role="group" aria-label={label}>
      <div className="ctx-menu-group-label" aria-hidden="true">
        {label}
      </div>
      {entries.map((entry) => (
        <Fragment key={entry.key}>
          {entry.separatorBefore ? <div className="ctx-sep" role="separator" /> : null}
          <MenuRow icon={entry.icon} label={entry.label} checked={entry.checked} onClick={entry.onSelect} />
        </Fragment>
      ))}
    </div>
  );

  const exportEntries: SubmenuEntry[] = [
    {
      key: 'markdown',
      icon: <FileTextIcon size={iconSize} />,
      label: 'Markdown',
      onSelect: onExportMarkdown,
    },
    {
      key: 'html',
      icon: <FileCodeIcon size={iconSize} />,
      label: 'HTML',
      onSelect: onExportHtml,
    },
  ];

  // One row per action; the builder decides which ones this surface shows.
  const rows: Record<SessionMenuAction, ReactNode> = {
    rename: (
      <MenuRow
        icon={<PencilIcon size={iconSize} />}
        label={t`重命名`}
        shortcut={shortcut(renameKey)}
        onClick={onRename}
      />
    ),
    pin: (
      <MenuRow
        icon={session.pinnedAt ? <PinOffIcon size={iconSize} /> : <PinIcon size={iconSize} />}
        label={session.pinnedAt ? t`取消置顶` : t`置顶`}
        shortcut={shortcut(pinKey)}
        onClick={onTogglePin}
      />
    ),
    // Drag sorting is a pointer gesture; the phone sheet gets explicit moves
    // for any manually ordered container instead.
    'move-up': (
      <MenuRow
        icon={<ArrowUpIcon size={iconSize} />}
        label={t`上移`}
        onClick={() => onMoveUp?.()}
        disabled={!canMoveUp}
      />
    ),
    'move-down': (
      <MenuRow
        icon={<ArrowDownIcon size={iconSize} />}
        label={t`下移`}
        onClick={() => onMoveDown?.()}
        disabled={!canMoveDown}
      />
    ),
    'move-to-project': sheet ? (
      flatEntries(t`移至项目`, projectEntries)
    ) : (
      <Submenu icon={<FolderInputIcon size={iconSize} />} label={t`移至项目`} items={projectEntries} />
    ),
    'move-to-section': sheet ? (
      flatEntries(t`移至分区`, sectionEntries)
    ) : (
      <Submenu icon={<LayersIcon size={iconSize} />} label={t`移至分区`} items={sectionEntries} />
    ),
    unread: (
      <MenuRow
        // The icon marks the row's subject, not the direction of the toggle:
        // one stable eye, with the label carrying the action. A crossed-out
        // eye reads as "hidden", not "unread".
        icon={<EyeIcon size={iconSize} />}
        label={session.unreadAt ? t`标记为已读` : t`标记为未读`}
        shortcut={!session.unreadAt ? shortcut(unreadKey) : undefined}
        onClick={() => onToggleUnread?.()}
      />
    ),
    find: (
      <MenuRow
        icon={<SearchIcon size={iconSize} />}
        label={t`在对话中查找`}
        shortcut={shortcut(findKey)}
        onClick={() => onFind?.()}
      />
    ),
    // A phone has no second window to put the conversation in.
    'new-window': (
      <MenuRow
        icon={<ExternalIcon size={iconSize} />}
        label={t`在新窗口打开`}
        shortcut={shortcut(newWindowKey)}
        onClick={onOpenInNewWindow}
      />
    ),
    reveal: (
      <MenuRow
        icon={<FolderOpenIcon size={iconSize} />}
        label={fileManagerActionLabel(platform, 'reveal')}
        onClick={() => onRevealFile?.()}
      />
    ),
    'copy-id': <MenuRow icon={<CopyIcon size={iconSize} />} label={t`复制会话 ID`} onClick={onCopyId} />,
    fork: <MenuRow icon={<GitBranchIcon size={iconSize} />} label={t`分叉会话`} onClick={onFork} />,
    // Export is desktop chrome: the phone sheet keeps only actions that make
    // sense on the device it is running on.
    export: <Submenu icon={<DownloadIcon size={iconSize} />} label={t`导出`} items={exportEntries} />,
    archive: (
      <MenuRow
        icon={session.archivedAt ? <ArchiveRestoreIcon size={iconSize} /> : <ArchiveIcon size={iconSize} />}
        label={session.archivedAt ? t`取消归档` : t`归档`}
        shortcut={shortcut(archiveKey)}
        onClick={onToggleArchive}
      />
    ),
    delete: (
      <MenuRow
        icon={<TrashIcon size={iconSize} />}
        label={t`永久删除`}
        shortcut={shortcut(deleteKey)}
        danger
        onClick={onDelete}
      />
    ),
  };

  const groups = buildSessionMenuGroups({
    sheet,
    archived: Boolean(session.archivedAt),
    unread: Boolean(onToggleUnread),
    find: Boolean(onFind),
    reveal: Boolean(showFileManager && onRevealFile),
    moveToProject: projectEntries.length > 0,
    moveToSection: sectionEntries.length > 0,
    moveSteps: Boolean(sheet && onMoveUp && onMoveDown),
    // The menu offers exactly what the session's runtime declares; a backend
    // without the capability hides the row instead of offering a failure.
    // Another writer's control owns the transcript: only the dock's safe fork
    // entry may fork while it lasts, never the full conversation menu row.
    rename: supportsFeature(backends, session.backend, 'rename'),
    fork: supportsFeature(backends, session.backend, 'fork') && !session.control,
    archive: supportsFeature(backends, session.backend, 'archive'),
    delete: supportsFeature(backends, session.backend, 'delete'),
  });

  return (
    <>
      {groups.map((group, index) => (
        <Fragment key={group.key}>
          {index > 0 ? <div className="ctx-sep" role="separator" /> : null}
          {group.actions.map((action) => (
            <Fragment key={action}>{rows[action]}</Fragment>
          ))}
        </Fragment>
      ))}
    </>
  );
}

export function SessionMenu({
  session,
  backends,
  x,
  y,
  alignRight,
  sheet = false,
  onClose,
  onFind,
  onRename,
  onCopyId,
  onRevealFile,
  onOpenInNewWindow,
  onFork,
  onExportMarkdown,
  onExportHtml,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onDelete,
  onMoveUp,
  onMoveDown,
  canMoveUp,
  canMoveDown,
  sectionTargets,
  currentSectionId,
  currentSectionName,
  onMoveToSection,
  onRemoveFromSection,
  onCreateSection,
  relocateProjects,
  onRelocate,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // The shared Sheet owns Escape, focus and scrim dismissal. A floating
    // popover closes when the next press lands outside it.
    if (sheet) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const onPointer = (event: PointerEvent) => {
      if (!isInsideFloatingLayer(event.target)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose, sheet]);

  useEffect(() => {
    if (sheet) return;
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }, [sheet]);

  // Measure nothing here: the shared layer flips above the pointer when the
  // menu would run off the bottom and shifts it inward horizontally.
  // The anchor lives above the sheet branch so hooks run in one order.
  const anchor = useMemo(() => pointAnchor(x, y), [x, y]);

  const actions = (
    <SessionActions
      session={session}
      backends={backends}
      sheet={sheet}
      onFind={onFind}
      onRename={onRename}
      onCopyId={onCopyId}
      onRevealFile={onRevealFile}
      onOpenInNewWindow={onOpenInNewWindow}
      onFork={onFork}
      onExportMarkdown={onExportMarkdown}
      onExportHtml={onExportHtml}
      onTogglePin={onTogglePin}
      onToggleUnread={onToggleUnread}
      onToggleArchive={onToggleArchive}
      onDelete={onDelete}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      canMoveUp={canMoveUp}
      canMoveDown={canMoveDown}
      sectionTargets={sectionTargets}
      currentSectionId={currentSectionId}
      currentSectionName={currentSectionName}
      onMoveToSection={onMoveToSection}
      onRemoveFromSection={onRemoveFromSection}
      onCreateSection={onCreateSection}
      relocateProjects={relocateProjects}
      onRelocate={onRelocate}
    />
  );

  if (sheet) {
    return (
      <Sheet title={session.title || t`会话`} label={t`会话操作`} onClose={onClose}>
        {actions}
      </Sheet>
    );
  }

  // The menu uses viewport coordinates, so it must sit outside any ancestor
  // that creates a containing block (`backdrop-filter` on the header, the
  // transformed mobile sidebar drawer); otherwise `fixed` is offset by it.
  return (
    <PopoverLayer
      anchor={anchor}
      placement={alignRight ? 'bottom-end' : 'bottom-start'}
      phonePlacement="floating"
      maxWidth={320}
      maxHeight={430}
      className="ctx-menu is-compact"
      role="menu"
      aria-label={t`会话操作`}
      panelRef={ref}
    >
      {actions}
    </PopoverLayer>
  );
}

import { useEffect, useMemo, useRef } from 'react';
import type { ProjectInfo } from '@hermit/protocol';
import { ArrowDownIcon, ArrowUpIcon, FolderOpenIcon, LayersIcon, PencilIcon, SquarePenIcon, TrashIcon } from './Icons';
import { Sheet } from './ui/Sheet';
import { Tip } from './ui/Tooltip';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { canShowFileManagerActions, fileManagerPlatform } from '../desktop';
import { fileManagerActionLabel } from '../utils/file-manager';
import { t } from '@lingui/core/macro';

interface Props {
  project: ProjectInfo;
  x: number;
  y: number;
  onClose: () => void;
  onRename: () => void;
  onOpenInFileManager: () => void;
  /** Groups this project's sessions under another project. */
  onMerge?: () => void;
  /** False when this project already has sources; a second hop is rejected. */
  canMerge?: boolean;
  onRemove: () => void;
  /** Phones present the same actions as the shared bottom sheet. */
  sheet?: boolean;
  /** Only the phone sheet offers a project-scoped new chat. */
  onNewChat?: () => void;
  canNewChat?: boolean;
  /** Phone sheet: reorder projects without HTML5 drag. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}

export function ProjectMenu({
  project,
  x,
  y,
  onClose,
  onRename,
  onOpenInFileManager,
  onMerge,
  canMerge = true,
  onRemove,
  sheet = false,
  onNewChat,
  canNewChat = true,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const iconSize = sheet ? 18 : 14;
  const rowClass = sheet ? 'session-menu-row' : undefined;
  const showFileManager = canShowFileManagerActions();
  const platform = fileManagerPlatform();

  useEffect(() => {
    // The shared Sheet owns Escape, focus and scrim dismissal.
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
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose, sheet]);

  useEffect(() => {
    if (sheet) return;
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({
      preventScroll: true,
    });
  }, [sheet]);

  const actions = (
    <>
      {onNewChat && (
        <button
          className={rowClass}
          role="menuitem"
          disabled={!canNewChat}
          onClick={() => {
            onClose();
            onNewChat();
          }}
        >
          <SquarePenIcon size={iconSize} />
          {t`在此项目新建会话`}
        </button>
      )}
      {sheet && onMoveUp && onMoveDown && (
        <>
          <button
            className={rowClass}
            role="menuitem"
            disabled={!canMoveUp}
            onClick={() => {
              onClose();
              onMoveUp();
            }}
          >
            <ArrowUpIcon size={iconSize} />
            {t`上移项目`}
          </button>
          <button
            className={rowClass}
            role="menuitem"
            disabled={!canMoveDown}
            onClick={() => {
              onClose();
              onMoveDown();
            }}
          >
            <ArrowDownIcon size={iconSize} />
            {t`下移项目`}
          </button>
          <div className="ctx-sep" />
        </>
      )}
      {onMerge && (
        <Tip text={canMerge ? undefined : t`已合并其他项目，项目合并只支持一层`}>
          <button className={rowClass} role="menuitem" disabled={!canMerge} onClick={onMerge}>
            <LayersIcon size={iconSize} />
            {t`合并到项目…`}
          </button>
        </Tip>
      )}
      <button className={rowClass} role="menuitem" onClick={onRename}>
        <PencilIcon size={iconSize} />
        {t`重命名项目`}
      </button>
      {showFileManager && (
        <button className={rowClass} role="menuitem" onClick={onOpenInFileManager}>
          <FolderOpenIcon size={iconSize} />
          {fileManagerActionLabel(platform, 'open')}
        </button>
      )}
      <div className="ctx-sep" />
      <button className={sheet ? 'session-menu-row is-danger' : undefined} role="menuitem" onClick={onRemove}>
        <TrashIcon size={iconSize} />
        {t`从主侧栏移除项目`}
      </button>
    </>
  );

  // The anchor lives above the sheet branch so hooks run in one order.
  const anchor = useMemo(() => pointAnchor(x, y), [x, y]);

  if (sheet) {
    return (
      <Sheet title={project.name} label={t`项目操作：${project.name}`} onClose={onClose}>
        {actions}
      </Sheet>
    );
  }

  return (
    <PopoverLayer
      anchor={anchor}
      placement="bottom-start"
      phonePlacement="floating"
      maxWidth={320}
      maxHeight={430}
      className="ctx-menu is-compact"
      role="menu"
      aria-label={t`项目操作：${project.name}`}
      panelRef={ref}
    >
      {actions}
    </PopoverLayer>
  );
}

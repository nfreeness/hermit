import { useEffect, useMemo } from 'react';
import { FolderPlusIcon, PlusIcon, SquarePenIcon } from './Icons';
import { MenuRow } from './ui/Menu';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { useMenuFocus } from './ui/useMenuFocus';
import { t } from '@lingui/core/macro';

interface Props {
  x: number;
  y: number;
  onNewChat: () => void;
  onCreateSection: () => void;
  onAddProject: () => void;
  onClose: () => void;
}

/** Right-click on the sidebar's blank area: the three creation actions. */
export function SidebarBlankMenu({ x, y, onNewChat, onCreateSection, onAddProject, onClose }: Props) {
  const anchor = useMemo(() => pointAnchor(x, y), [x, y]);
  const { panelRef, focusFirst } = useMenuFocus();

  useEffect(() => {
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
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [onClose]);

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <PopoverLayer
      anchor={anchor}
      panelRef={panelRef}
      onPlaced={focusFirst}
      placement="bottom-start"
      phonePlacement="floating"
      maxWidth={280}
      className="ctx-menu is-compact"
      role="menu"
      aria-label={t`侧栏操作`}
    >
      <MenuRow icon={<SquarePenIcon size={14} />} label={t`新建会话`} onClick={run(onNewChat)} />
      <MenuRow icon={<FolderPlusIcon size={14} />} label={t`新建分区`} onClick={run(onCreateSection)} />
      <MenuRow icon={<PlusIcon size={14} />} label={t`添加项目`} onClick={run(onAddProject)} />
    </PopoverLayer>
  );
}

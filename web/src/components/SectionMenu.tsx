import { useEffect, useMemo } from 'react';
import { PencilIcon, TrashIcon } from './Icons';
import { MenuRow } from './ui/Menu';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { Sheet } from './ui/Sheet';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { useMenuFocus } from './ui/useMenuFocus';
import { t } from '@lingui/core/macro';

interface Props {
  name: string;
  x: number;
  y: number;
  sheet?: boolean;
  onRename: () => void;
  onRemove: () => void;
  onClose: () => void;
}

/** Section actions: rename, remove. Reordering is the block drag path. */
export function SectionMenu({ name, x, y, sheet = false, onRename, onRemove, onClose }: Props) {
  const anchor = useMemo(() => pointAnchor(x, y), [x, y]);
  const { panelRef, focusFirst } = useMenuFocus(!sheet);

  useEffect(() => {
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
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [onClose, sheet]);

  const actions = (
    <>
      <MenuRow
        icon={<PencilIcon size={sheet ? 18 : 14} />}
        label={t`重命名分区`}
        onClick={() => {
          onClose();
          onRename();
        }}
      />
      <div className="ctx-sep" role="separator" />
      <MenuRow
        icon={<TrashIcon size={sheet ? 18 : 14} />}
        label={t`移除分区`}
        danger
        onClick={() => {
          onClose();
          onRemove();
        }}
      />
    </>
  );

  if (sheet) {
    return (
      <Sheet title={name} label={t`分区操作：${name}`} onClose={onClose}>
        {actions}
      </Sheet>
    );
  }

  return (
    <PopoverLayer
      anchor={anchor}
      panelRef={panelRef}
      onPlaced={focusFirst}
      placement="bottom-end"
      phonePlacement="floating"
      maxWidth={300}
      maxHeight={430}
      className="ctx-menu is-compact"
      role="menu"
      aria-label={t`分区操作：${name}`}
    >
      {actions}
    </PopoverLayer>
  );
}

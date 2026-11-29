import { useEffect, useMemo } from 'react';
import type { SessionSortMode } from '@hermit/protocol';
import { ArrowUpDownIcon, ClockIcon, FolderPlusIcon, HandIcon } from './Icons';
import { MenuRow, Submenu } from './ui/Menu';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { useMenuFocus } from './ui/useMenuFocus';
import { t } from '@lingui/core/macro';

interface Props {
  x: number;
  y: number;
  mode: SessionSortMode;
  onSelectMode: (mode: SessionSortMode) => void;
  onCreateSection: () => void;
  onClose: () => void;
}

/** The "项目" section header menu: global sort mode and section creation. */
export function SidebarMenu({ x, y, mode, onSelectMode, onCreateSection, onClose }: Props) {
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
      aria-label={t`排序与分区`}
    >
      <Submenu
        icon={<ArrowUpDownIcon size={14} />}
        label={t`会话排序方式`}
        items={[
          {
            key: 'manual',
            icon: <HandIcon size={14} />,
            label: t`手动排序`,
            checked: mode === 'manual',
            onSelect: () => {
              onClose();
              onSelectMode('manual');
            },
          },
          {
            key: 'updated',
            icon: <ClockIcon size={14} />,
            label: t`最近更新`,
            checked: mode === 'updated',
            onSelect: () => {
              onClose();
              onSelectMode('updated');
            },
          },
        ]}
      />
      <MenuRow
        icon={<FolderPlusIcon size={14} />}
        label={t`新建分区`}
        onClick={() => {
          onClose();
          onCreateSection();
        }}
      />
    </PopoverLayer>
  );
}

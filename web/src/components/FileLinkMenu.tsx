import { useEffect, useMemo, useRef } from 'react';
import { CopyIcon, ExternalIcon, FolderOpenIcon } from './Icons';
import { MenuRow } from './ui/Menu';
import { PopoverLayer, pointAnchor } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { t } from '@lingui/core/macro';

interface Props {
  x: number;
  y: number;
  /**
   * Null when this window cannot promise the host's file manager is in front
   * of the reader; the row is then left out instead of failing on click.
   */
  revealLabel: string | null;
  onCopyPath: () => void;
  onOpenExternal: () => void;
  onReveal: () => void;
  onClose: () => void;
}

/**
 * Right-click menu for a file reference in prose. A plain click previews the
 * file inside the workbench, so this menu carries the actions a click cannot
 * express: hand the file to the host's default application, copy the resolved
 * absolute path, and select it in the host's file manager. Previewing stays on
 * the click, so this menu never duplicates it.
 */
export function FileLinkMenu({ x, y, revealLabel, onCopyPath, onOpenExternal, onReveal, onClose }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);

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
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }, []);

  const anchor = useMemo(() => pointAnchor(x, y), [x, y]);

  return (
    <PopoverLayer
      anchor={anchor}
      placement="bottom-start"
      maxWidth={280}
      className="ctx-menu is-compact"
      role="menu"
      aria-label={t`文件操作`}
      panelRef={ref}
    >
      <MenuRow
        icon={<ExternalIcon />}
        label={t`用默认应用打开`}
        onClick={() => {
          onClose();
          onOpenExternal();
        }}
      />
      <MenuRow
        icon={<CopyIcon />}
        label={t`复制路径`}
        onClick={() => {
          onClose();
          onCopyPath();
        }}
      />
      {revealLabel ? (
        <MenuRow
          icon={<FolderOpenIcon />}
          label={revealLabel}
          onClick={() => {
            onClose();
            onReveal();
          }}
        />
      ) : null}
    </PopoverLayer>
  );
}

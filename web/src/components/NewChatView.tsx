import { useEffect, useRef, useState } from 'react';
import type { ProjectInfo } from '@hermit/protocol';
import { CheckIcon, ChevronDown, FolderIcon, FolderPlusIcon, PlusIcon } from './Icons';
import { LogoMark } from './LogoMark';
import { Tip } from './ui/Tooltip';
import { PopoverLayer } from './ui/PopoverLayer';
import { isInsideFloatingLayer } from './ui/floatingLayers';
import { useOverlayBack } from '../utils/overlayBack';
import { projectForPath, projectPaths, type NewChatFallback } from '../utils/projectPaths';
import { t } from '@lingui/core/macro';

interface Props {
  projects: ProjectInfo[];
  projectPath: string | null;
  /**
   * Set when the remembered directory cannot host this draft: the chat starts
   * at the resolved target, and the hint says which directory was left and why.
   */
  fallback?: NewChatFallback | null;
  onSelectProject: (path: string) => void;
  onAddProject: () => void;
}

function baseName(value: string | null): string {
  if (!value) return '';
  return value.split('/').filter(Boolean).pop() || value;
}

/**
 * Empty state for a new conversation. The composer below owns the input,
 * model picker, runtime and modes; this picks the working directory the
 * conversation will start in.
 */
export function NewChatView({ projects, projectPath, fallback, onSelectProject, onAddProject }: Props) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // The project picker floats over the hero: back dismisses it first.
  useOverlayBack(open, () => setOpen(false));
  const current = projectForPath(projects, projectPath);
  // A member spelling (merged source, worktree, symlink history) keeps its
  // real cwd for this chat, but the picker names the project it belongs to.
  // Showing the suffix avoids pretending the working directory changed.
  const fromMember = Boolean(current && projectPath && projectPath !== current.path);
  const name = current
    ? fromMember
      ? t`${current.name}（${baseName(projectPath)}）`
      : current.name
    : baseName(projectPath) || t`选择项目`;

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="new-chat-view">
      <div className="new-chat-brand">
        <LogoMark className="new-chat-mark" />
        <span className="new-chat-wordmark">Hermit</span>
      </div>
      <div className="new-chat-project">
        <div className="new-chat-controls">
          <Tip text={t`切换项目`} side="bottom" disabled={open}>
            <button
              ref={triggerRef}
              className={`project-pill ${open ? 'active' : ''}`}
              onClick={() => setOpen((value) => !value)}
              aria-haspopup="listbox"
              aria-expanded={open}
            >
              <FolderIcon size={12} />
              <span className="project-pill-name">{name}</span>
              <ChevronDown size={12} />
            </button>
          </Tip>
        </div>
        {fallback && (
          <p className="new-chat-note">
            {fallback.reason === 'unlisted'
              ? t`原目录 ${fallback.source} 已不在项目列表中，已在“${name}”中新建会话。`
              : t`原目录 ${fallback.source} 不存在，已在“${name}”中新建会话。`}
          </p>
        )}
        {open && (
          <PopoverLayer
            anchor={triggerRef.current}
            placement="bottom-end"
            maxWidth={300}
            maxHeight={320}
            phonePlacement="floating"
            className="project-popover"
            role="listbox"
            aria-label={t`选择项目`}
            panelRef={menuRef}
          >
            <button
              className="project-popover-add"
              onClick={() => {
                setOpen(false);
                onAddProject();
              }}
            >
              <FolderPlusIcon size={14} />
              <span className="project-popover-body">
                <span className="project-popover-name">{t`添加项目…`}</span>
              </span>
              <PlusIcon size={13} />
            </button>
            <div className="popover-sep" />
            {projects.map((project) => {
              const missing = project.exists === false;
              const selected = projectPaths(project).includes(projectPath ?? '');
              return (
                <button
                  key={project.id}
                  className={`project-popover-item ${selected ? 'selected' : ''}`}
                  role="option"
                  aria-selected={selected}
                  disabled={missing}
                  onClick={() => {
                    setOpen(false);
                    onSelectProject(project.path);
                  }}
                >
                  <FolderIcon size={14} />
                  <span className="project-popover-body">
                    <span className="project-popover-name">{project.name}</span>
                    <span className="project-popover-path">
                      {missing ? t`${project.path}（目录不存在）` : project.path}
                    </span>
                  </span>
                  {selected && <CheckIcon size={13} />}
                </button>
              );
            })}
          </PopoverLayer>
        )}
      </div>
    </div>
  );
}

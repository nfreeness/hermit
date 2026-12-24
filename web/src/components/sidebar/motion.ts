import type { ProjectInfo, SessionSummary, SidebarSection } from '@hermit/protocol';
import { projectForPath } from '../../utils/projectPaths';
import type { SidebarMode } from './mode';

/** The sidebar actions that animate the row leaving its container. */
export type SidebarMotionAction = 'pin' | 'unpin' | 'archive';

export interface SidebarActionPlan {
  /** A no-op never captures a ghost or walks the structure version. */
  valid: boolean;
  /** Clone the row into a fading ghost before the callback runs. */
  leave: boolean;
  /** Record the target for the next structure commit to highlight. */
  arrival: boolean;
}

/**
 * Decide what an action should animate before the existing callback runs.
 * Pinning and unpinning only move a row in the project view: the activity view
 * keeps the same row in the same time bucket, so it stays still there.
 */
export function planSidebarAction(
  session: Pick<SessionSummary, 'pinnedAt' | 'archivedAt'>,
  action: SidebarMotionAction,
  mode: SidebarMode,
): SidebarActionPlan {
  const valid =
    action === 'pin'
      ? !session.pinnedAt && !session.archivedAt
      : action === 'unpin'
        ? Boolean(session.pinnedAt)
        : !session.archivedAt;
  if (!valid) return { valid: false, leave: false, arrival: false };
  if (action === 'archive') return { valid: true, leave: true, arrival: false };
  if (mode === 'activity') return { valid: true, leave: false, arrival: false };
  return { valid: true, leave: true, arrival: true };
}

/** The latest structure snapshot has to match what the action promised. */
export function arrivalStateMatches(
  session: Pick<SessionSummary, 'pinnedAt' | 'archivedAt'> | null | undefined,
  action: 'pin' | 'unpin',
): boolean {
  if (!session || session.archivedAt) return false;
  return action === 'pin' ? Boolean(session.pinnedAt) : !session.pinnedAt;
}

export type SidebarArrivalTarget =
  | { kind: 'pinned' }
  | { kind: 'section'; id: string }
  | { kind: 'project'; path: string }
  | { kind: 'projects' }
  | null;

export interface SidebarArrivalInput {
  mode: SidebarMode;
  action: 'pin' | 'unpin';
  session: Pick<SessionSummary, 'id' | 'projectPath' | 'pinnedAt' | 'archivedAt'> | null | undefined;
  sections: readonly SidebarSection[];
  projects: readonly ProjectInfo[];
  /** False when the projects block is closed and its groups are unmounted. */
  projectsMounted?: boolean;
}

/**
 * Describe where the moved row can land, without building a selector or
 * touching the DOM. A custom section owns its members before their project
 * does; an unpinned row falls back to its project, and a project whose group is
 * not mounted is represented by the projects section head.
 */
export function resolveArrivalTarget({
  mode,
  action,
  session,
  sections,
  projects,
  projectsMounted = true,
}: SidebarArrivalInput): SidebarArrivalTarget {
  if (mode !== 'projects') return null;
  if (!session || session.archivedAt) return null;
  if (!arrivalStateMatches(session, action)) return null;
  if (action === 'pin') return { kind: 'pinned' };
  const section = sections.find((item) => item.sessionIds.includes(session.id));
  if (section) return { kind: 'section', id: section.id };
  if (!session.projectPath) return null;
  const project = projectForPath([...projects], session.projectPath);
  if (!project) return null;
  if (!projectsMounted) return { kind: 'projects' };
  return { kind: 'project', path: project.path };
}

/**
 * Rendered rows that were not part of the compact preview when "显示全部" was
 * clicked, in render order without duplicates.
 */
export function newSessionIds(previousIds: ReadonlySet<string>, renderedIds: Iterable<string>): string[] {
  const added: string[] = [];
  const seen = new Set<string>();
  for (const id of renderedIds) {
    if (!id || previousIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    added.push(id);
  }
  return added;
}

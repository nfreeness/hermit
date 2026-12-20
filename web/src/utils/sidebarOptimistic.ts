import {
  type AccountPreferences,
  normalizeSidebarBlockOrder,
  SIDEBAR_BLOCK_PINNED,
  SIDEBAR_BLOCK_PROJECTS,
  type SessionSortMode,
  type SidebarSection,
} from '@hermit/protocol';

/**
 * Mirror the server's create-section rule so an optimistically inserted
 * section has the same id, block slot and canonical section order the
 * authoritative snapshot will return.
 */
export function insertSidebarSectionOptimistic(
  current: AccountPreferences,
  section: { id: string; name: string },
): AccountPreferences {
  const existing = current.sidebarSections ?? [];
  const sections: SidebarSection[] = [...existing, { ...section, sessionIds: [] }];
  const blocks = normalizeSidebarBlockOrder(current.sidebarBlockOrder, existing);
  let insertAt: number | null = null;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const blockId = blocks[index];
    if (blockId !== SIDEBAR_BLOCK_PINNED && blockId !== SIDEBAR_BLOCK_PROJECTS) {
      insertAt = index + 1;
      break;
    }
  }
  if (insertAt === null) {
    const projects = blocks.indexOf(SIDEBAR_BLOCK_PROJECTS);
    insertAt = projects >= 0 ? projects : blocks.length;
  }
  blocks.splice(insertAt, 0, section.id);
  const byId = new Map(sections.map((item) => [item.id, item]));
  const ordered = blocks.map((id) => byId.get(id)).filter((item): item is SidebarSection => Boolean(item));
  const canonical = ordered.length === sections.length ? ordered : sections;
  return { ...current, sidebarSections: canonical, sidebarBlockOrder: blocks };
}

export function renameSidebarSectionOptimistic(
  current: AccountPreferences,
  sectionId: string,
  name: string,
): AccountPreferences {
  return {
    ...current,
    sidebarSections: current.sidebarSections?.map((section) =>
      section.id === sectionId ? { ...section, name } : section,
    ),
  };
}

export function deleteSidebarSectionOptimistic(current: AccountPreferences, sectionId: string): AccountPreferences {
  return {
    ...current,
    sidebarSections: current.sidebarSections?.filter((section) => section.id !== sectionId),
    sidebarBlockOrder: current.sidebarBlockOrder?.filter((id) => id !== sectionId),
  };
}

export function setSessionSortModeOptimistic(current: AccountPreferences, mode: SessionSortMode): AccountPreferences {
  return { ...current, sessionSortMode: mode };
}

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
 * authoritative snapshot will return. A carried `sessionId` is detached from
 * every older section and placed in the new one in the same step.
 */
export function insertSidebarSectionOptimistic(
  current: AccountPreferences,
  section: { id: string; name: string; sessionId?: string },
): AccountPreferences {
  const movedId = section.sessionId;
  const existing = (current.sidebarSections ?? []).map((item) => {
    if (!movedId || !item.sessionIds.includes(movedId)) return item;
    return { ...item, sessionIds: item.sessionIds.filter((id) => id !== movedId) };
  });
  const sections: SidebarSection[] = [
    ...existing,
    { id: section.id, name: section.name, sessionIds: movedId ? [movedId] : [] },
  ];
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

/** Move a session into a section without touching its pin state or rank. */
export function moveSessionToSectionOptimistic(
  current: AccountPreferences,
  sessionId: string,
  sectionId: string,
): AccountPreferences {
  return {
    ...current,
    sidebarSections: current.sidebarSections?.map((section) => ({
      ...section,
      sessionIds:
        section.id === sectionId
          ? [sessionId, ...section.sessionIds.filter((id) => id !== sessionId)]
          : section.sessionIds.filter((id) => id !== sessionId),
    })),
  };
}

/** Remove a session from every section without touching its pin state. */
export function removeSessionFromSectionsOptimistic(
  current: AccountPreferences,
  sessionId: string,
): AccountPreferences {
  return {
    ...current,
    sidebarSections: current.sidebarSections?.map((section) =>
      section.sessionIds.includes(sessionId)
        ? { ...section, sessionIds: section.sessionIds.filter((id) => id !== sessionId) }
        : section,
    ),
  };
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

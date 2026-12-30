import { DEFAULT_SIDEBAR_NAV_HIDDEN, DEFAULT_SIDEBAR_NAV_ORDER } from '@hermit/protocol';

/**
 * Destinations that can be pinned to the sidebar or tucked under More.
 * 新建会话 and 设置 are fixed, and the update button follows the update state,
 * so none of those belong here.
 */
export const SIDEBAR_NAV_DESTINATIONS = DEFAULT_SIDEBAR_NAV_ORDER;

export type SidebarNavDestinationId = (typeof SIDEBAR_NAV_DESTINATIONS)[number];

const KNOWN = new Set<string>(SIDEBAR_NAV_DESTINATIONS);

function isDestinationId(value: string): value is SidebarNavDestinationId {
  return KNOWN.has(value);
}

/** Registry order with saved ids in their chosen slots; new ids append. */
export function resolveSidebarNavOrder(stored: readonly string[] | undefined): SidebarNavDestinationId[] {
  const out: SidebarNavDestinationId[] = [];
  const seen = new Set<SidebarNavDestinationId>();
  for (const raw of stored ?? []) {
    if (typeof raw !== 'string' || !isDestinationId(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  for (const id of SIDEBAR_NAV_DESTINATIONS) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

/**
 * Effective hidden ids. An absent snapshot uses the built-in default
 * (远程连接 under More); an explicit empty array means every destination is
 * shown directly.
 */
export function resolveSidebarNavHidden(stored: readonly string[] | undefined): Set<SidebarNavDestinationId> {
  const source = stored ?? DEFAULT_SIDEBAR_NAV_HIDDEN;
  const out = new Set<SidebarNavDestinationId>();
  for (const raw of source) {
    if (typeof raw === 'string' && isDestinationId(raw)) out.add(raw);
  }
  return out;
}

import { createContext, useContext, useState, type ReactNode } from 'react';
import { createHoverCardGroupHost, type HoverCardGroupApi, type HoverCardGroupHost } from './hoverCardMachine';

const HoverCardGroupContext = createContext<HoverCardGroupApi | null>(null);

/** Stable coordinator for one physical sidebar list and its active card portal. */
export function useHoverCardGroupHost(): HoverCardGroupHost {
  const [host] = useState(createHoverCardGroupHost);
  return host;
}

/** Provides group state to `HoverCard`s without adding a DOM node of its own. */
export function HoverCardGroupProvider({ host, children }: { host: HoverCardGroupHost; children: ReactNode }) {
  return <HoverCardGroupContext.Provider value={host.api}>{children}</HoverCardGroupContext.Provider>;
}

export function useHoverCardGroup(): HoverCardGroupApi | null {
  return useContext(HoverCardGroupContext);
}

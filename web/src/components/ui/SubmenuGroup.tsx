import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

interface SubmenuGroupValue {
  open: string | null;
  show: (key: string) => void;
  hide: (key: string) => void;
}

const SubmenuGroupContext = createContext<SubmenuGroupValue | null>(null);

/**
 * Sibling submenus inside one menu panel: only one stays open, so hovering
 * from one trigger to the next swaps panels in a single state update instead
 * of leaving the previous panel visible beside the new one.
 */
export function SubmenuGroup({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  const value = useMemo<SubmenuGroupValue>(
    () => ({
      open,
      show: setOpen,
      hide: (key) => setOpen((current) => (current === key ? null : current)),
    }),
    [open],
  );
  return <SubmenuGroupContext.Provider value={value}>{children}</SubmenuGroupContext.Provider>;
}

export function useSubmenuGroup(): SubmenuGroupValue | null {
  return useContext(SubmenuGroupContext);
}

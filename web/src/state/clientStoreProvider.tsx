import { useEffect, useState, type ReactNode } from 'react';
import { createClientStores, type ClientStoreOptions } from './clientStores';
import { ClientStoresContext } from './clientStoreContext';

export { useClientStores } from './clientStoreContext';

/**
 * Creates the stores once per provider instance (one per browser/desktop
 * window) and disposes them — subscriptions, coalescing timer and indexes —
 * when the window unmounts.
 */
export function ClientStoreProvider({ children, options }: { children: ReactNode; options?: ClientStoreOptions }) {
  const [stores] = useState(() => createClientStores(options));
  useEffect(() => () => stores.dispose(), [stores]);
  return <ClientStoresContext.Provider value={stores}>{children}</ClientStoresContext.Provider>;
}

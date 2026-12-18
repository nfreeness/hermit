import { createContext, useContext } from 'react';
import type { ClientStores } from './clientStores';

/** The per-window store bundle, provided by `ClientStoreProvider`. */
export const ClientStoresContext = createContext<ClientStores | null>(null);

export function useClientStores(): ClientStores {
  const stores = useContext(ClientStoresContext);
  if (!stores) throw new Error('ClientStoreProvider is missing');
  return stores;
}

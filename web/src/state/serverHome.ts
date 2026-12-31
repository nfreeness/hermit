import { useEffect, useState } from 'react';
import type { MetaInfo } from '../api';
import { getCachedServerMeta, loadServerMeta, onServerMeta } from '../serverMeta';

/**
 * The server account's home directory, shared across callers and read from
 * the same `/api/meta` snapshot as the capability contract. Returns null until
 * `/api/meta` answers (or when it fails), so callers fall back to the full
 * path instead of guessing.
 */
export function useServerHome(): string | null {
  const [home, setHome] = useState<string | null>(() => getCachedServerMeta()?.home || null);

  useEffect(() => {
    let active = true;
    const apply = (meta: MetaInfo) => {
      if (active) setHome(meta.home || null);
    };
    const off = onServerMeta(apply);
    const cached = getCachedServerMeta();
    if (cached) apply(cached);
    else
      loadServerMeta()
        .then(apply)
        .catch(() => {});
    return () => {
      active = false;
      off();
    };
  }, []);

  return home;
}

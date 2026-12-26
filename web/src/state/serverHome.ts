import { useEffect, useState } from 'react';
import { api } from '../api';

let cachedHome: string | null = null;
let pending: Promise<string | null> | null = null;

function loadServerHome(): Promise<string | null> {
  if (!pending) {
    pending = api
      .meta()
      .then((meta) => {
        cachedHome = meta.home || null;
        return cachedHome;
      })
      .catch(() => null);
  }
  return pending;
}

/**
 * The server account's home directory, shared across callers. Returns null
 * until `/api/meta` answers (or when it fails), so callers fall back to the
 * full path instead of guessing.
 */
export function useServerHome(): string | null {
  const [home, setHome] = useState<string | null>(cachedHome);

  useEffect(() => {
    if (home !== null) return;
    let active = true;
    void loadServerHome().then((value) => {
      if (active) setHome(value);
    });
    return () => {
      active = false;
    };
  }, [home]);

  return home;
}

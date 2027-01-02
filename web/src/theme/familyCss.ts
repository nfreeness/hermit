import type { ThemeFamily } from '@hermit/protocol';

type CssLoader = () => Promise<unknown>;

/**
 * Family colour skins are separate CSS modules so only the active family ships
 * in the entry stylesheet. The glob derives the family list from the token CSS
 * files; each family has a light and a dark module.
 */
const modules = import.meta.glob('../styles/tokens.*.css');
const loaders = new Map<string, CssLoader[]>();

for (const [file, load] of Object.entries(modules)) {
  const match = file.match(/\/tokens\.([\w-]+)(\.dark)?\.css$/);
  if (!match) continue;
  const id = match[1];
  if (id === 'light' || id === 'dark') continue;
  const list = loaders.get(id) ?? [];
  list.push(load as CssLoader);
  loaders.set(id, list);
}

const loading = new Map<ThemeFamily, Promise<void>>();
const loaded = new Set<ThemeFamily>();

/** Resolves once the family's colour rules are present in the document. */
export function loadFamilyCss(family: ThemeFamily): Promise<void> {
  if (loaded.has(family)) return Promise.resolve();
  const pending = loading.get(family);
  if (pending) return pending;
  const familyLoaders = loaders.get(family);
  if (!familyLoaders || familyLoaders.length === 0) return Promise.resolve();
  const promise = Promise.all(familyLoaders.map((load) => load()))
    .then(() => {
      loaded.add(family);
    })
    .finally(() => {
      loading.delete(family);
    });
  loading.set(family, promise);
  return promise;
}

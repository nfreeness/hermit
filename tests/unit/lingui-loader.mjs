export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@lingui/core/macro') {
    return {
      url: new URL('./lingui-macro-shim.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    // Source modules import each other without extensions (Vite/tsc resolve
    // them) or with the emitted `.js` name (desktop uses NodeNext). Node's ESM
    // loader does neither, so retry a relative specifier as `.ts` before
    // giving up.
    if (specifier.startsWith('.')) {
      if (!/\.[cm]?[jt]sx?$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      if (specifier.endsWith('.js')) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
    }
    throw error;
  }
}

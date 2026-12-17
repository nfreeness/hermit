// Unit tests run the TypeScript sources directly through Node's type stripper,
// which cannot execute Lingui's compile-time macro. This shim keeps the tests
// on the zh-CN source strings: tagged templates interpolate their values and
// descriptor messages return the source text. Browser and production builds
// still go through @lingui/babel-plugin-lingui-macro via Vite.
//
// A test that simulates a catalog switch may set `globalThis.__linguiTestTranslate`
// to a `(message) => string` hook; unset (the default), every label stays on
// the source text.
function translate(message) {
  const hook = globalThis.__linguiTestTranslate;
  return typeof hook === 'function' ? hook(message) : message;
}

export function t(strings, ...values) {
  if (strings && typeof strings === 'object' && Array.isArray(strings.raw)) {
    let out = '';
    for (let index = 0; index < strings.length; index += 1) {
      out += strings[index];
      if (index < values.length) out += String(values[index] ?? '');
    }
    return translate(out);
  }
  if (typeof strings === 'string') return translate(strings);
  return translate(strings?.message ?? '');
}

export const msg = t;
export const defineMessage = (message) => message;

export function plural(value, options) {
  return options[value] ?? options.other;
}

export function select(value, options) {
  return options[value] ?? options.other;
}

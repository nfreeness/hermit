import { claudeExtensionProvider } from '../claude/extensions-provider.js';
import { codexExtensionProvider } from '../codex/extensions.js';
import { extensions } from './registry.js';

/**
 * Importing this module fills the default registry.
 *
 * Every provider registers itself for the same reason harnesses do: the router
 * asks the registry which runtime has an extension surface, so it never keeps
 * a second list that can drift from the implementations.
 */
extensions.register(claudeExtensionProvider);
extensions.register(codexExtensionProvider);

export { extensions };
export { ExtensionProviderRegistry } from './registry.js';
export type { ExtensionListContext, ExtensionProvider, ExtensionWriteOutcome } from './provider.js';

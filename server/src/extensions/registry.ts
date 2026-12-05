import type { AgentBackend } from '@hermit/protocol';
import type { ExtensionProvider } from './provider.js';

/**
 * The provider registry.
 *
 * One provider per backend; a second registration is a wiring bug, not a
 * feature. The default instance is filled by `index.ts` when the server loads,
 * and tests build their own instance so they never depend on which runtimes
 * the machine has installed.
 */
export class ExtensionProviderRegistry {
  private readonly providers = new Map<AgentBackend, ExtensionProvider>();

  register(provider: ExtensionProvider): void {
    if (this.providers.has(provider.id)) {
      throw new Error(`extension provider already registered for ${provider.id}`);
    }
    this.providers.set(provider.id, provider);
  }

  get(backend: AgentBackend): ExtensionProvider | null {
    return this.providers.get(backend) ?? null;
  }

  list(): ExtensionProvider[] {
    return [...this.providers.values()];
  }
}

export const extensions = new ExtensionProviderRegistry();

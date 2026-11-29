import type { ResolvedPrompt } from './harness.js';

/**
 * The SDK form of a resolved prompt. `none` must stay `undefined`: passing an
 * empty string or an empty preset would change the request. A preset is always
 * the CLI's own `claude_code`, so its per-model rendering stays the CLI's job.
 */
export function toSdkSystemPrompt(
  prompt: ResolvedPrompt,
):
  | string
  | { type: 'custom'; prompt: string }
  | { type: 'preset'; preset: 'claude_code'; append?: string }
  | undefined {
  switch (prompt.kind) {
    case 'none':
      return undefined;
    case 'preset':
      return { type: 'preset', preset: 'claude_code' };
    case 'append':
      return { type: 'preset', preset: 'claude_code', append: prompt.text };
    case 'custom':
      return { type: 'custom', prompt: prompt.text };
  }
}

import type { UpdateAdapter } from './updateCoordinator.js';

/**
 * Dev-shell fixture for the rail and About states.
 *
 * Only recognised when the app is unpackaged, so a shipped build can never
 * enter this path. Usage:
 *
 *   HERMIT_UPDATE_MOCK=available pnpm desktop:dev
 *   HERMIT_UPDATE_MOCK=ready     pnpm desktop:dev
 *   HERMIT_UPDATE_MOCK=error     pnpm desktop:dev
 */
export type UpdateMockMode = 'available' | 'ready' | 'error';

export function updateMockMode(raw: string | undefined): UpdateMockMode | null {
  if (raw === 'available' || raw === 'ready' || raw === 'error') return raw;
  return null;
}

const MOCK_VERSION = '9.9.9';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createMockUpdaterAdapter(mode: UpdateMockMode): UpdateAdapter {
  return {
    async check(): Promise<{ version: string } | null> {
      await wait(700);
      if (mode === 'error') {
        throw Object.assign(new Error('mock manifest unavailable'), {
          code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
        });
      }
      return { version: MOCK_VERSION };
    },

    async download(onProgress: (percent: number) => void): Promise<void> {
      if (mode === 'ready') {
        onProgress(100);
        await wait(400);
        return;
      }
      const steps = 20;
      for (let index = 1; index <= steps; index += 1) {
        await wait(160);
        onProgress((index / steps) * 100);
      }
    },

    install(): void {
      /* Main shows a dialog instead of replacing the dev shell. */
    },
  };
}

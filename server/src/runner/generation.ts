/**
 * Runner generation environment parsing, kept free of logging/config imports so
 * entry points can validate the generation before choosing a log role.
 */
export const RUNNER_GENERATION_ENV = 'HERMIT_RUNNER_GENERATION';

export function runnerGeneration(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RUNNER_GENERATION_ENV];
  if (raw === undefined) return 1;
  const normalized = raw.trim();
  if (!/^[1-9][0-9]*$/.test(normalized)) return 1;
  const value = Number(normalized);
  return Number.isSafeInteger(value) ? value : 1;
}

/**
 * Strict generation parser for the supervised Runner entry: returns null when
 * `HERMIT_RUNNER_GENERATION` is missing, non-positive or not a safe integer.
 * Unlike `runnerGeneration`, it never falls back to 1.
 */
export function parseRunnerGeneration(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const normalized = raw.trim();
  if (!/^[1-9][0-9]*$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

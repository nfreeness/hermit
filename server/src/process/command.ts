/**
 * Whether a command line belongs to a Hermit server process.
 *
 * Desktop / tests / perf run `node --import tsx <entry>`; `pnpm dev|start`
 * runs `tsx src/index.ts` (whose child command names the tsx loader path).
 * The desktop shell keeps an isomorphic copy in
 * `desktop/electron/processIdentity.ts` (it cannot import server sources at
 * runtime); `tests/unit/desktopIdentity.test.ts` checks the two agree.
 */
export function isHermitServerCommand(command: string): boolean {
  const normalized = command.replace(/\s+/g, ' ');
  const namesServerEntry = /(?:^|\s)(?:\S*\/)?src\/index\.ts(?:\s|$)/.test(normalized);
  if (!namesServerEntry) return false;
  // Desktop / tests / perf run `node --import tsx <entry>`; `pnpm dev|start`
  // runs `tsx src/index.ts` (whose child command names the tsx loader).
  if (/\btsx\b/.test(normalized)) return true;
  return /(?:^|\/)server\/src\/index\.ts(?:\s|$)/.test(normalized) && /hermit/i.test(normalized);
}

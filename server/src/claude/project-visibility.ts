import type { ProjectVisibility } from '@hermit/protocol';

/**
 * The three sets the sidebar's project list is built from.
 *
 * - `claimed`: projects the user added or renamed (`config.projects`). Written
 *   only by an explicit add/rename.
 * - `discovered`: working directories a transcript records. Derived on every
 *   read from the transcripts themselves; never written back to the config.
 * - `hidden`: projects the user removed (`config.hiddenProjects`). A tombstone,
 *   not a claim: it outranks discovery in both visibility modes, and adding
 *   the project again clears it.
 */
interface ProjectVisibilityInput {
  claimed: Iterable<string>;
  discovered: Iterable<string>;
  hidden: Iterable<string>;
  visibility: ProjectVisibility;
}

/**
 * The paths the sidebar may show. Pure so the set algebra — especially "a
 * removed project never comes back through discovery" — is testable without a
 * filesystem.
 */
export function resolveVisibleProjects({
  claimed,
  discovered,
  hidden,
  visibility,
}: ProjectVisibilityInput): Set<string> {
  const hiddenSet = new Set(hidden);
  const visible = new Set<string>();
  for (const projectPath of claimed) {
    if (!hiddenSet.has(projectPath)) visible.add(projectPath);
  }
  if (visibility === 'all') {
    for (const projectPath of discovered) {
      if (!hiddenSet.has(projectPath)) visible.add(projectPath);
    }
  }
  return visible;
}

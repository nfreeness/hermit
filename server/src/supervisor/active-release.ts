/**
 * Resolves the active release for a Supervisor start.
 *
 * Path a (recorded): takeover of a live recorded API or handoff recovery when
 * the recorded activeRelease and its api/web directories are still usable.
 * Path b (anchor): cold start, old-shell `switch`, missing/unusable record or
 * a dead/mismatched recorded API — the startup anchor becomes the release.
 */
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ActiveRelease, SupervisorState } from './schema.js';

export interface RuntimeIdentityLike {
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: 'node' | 'electron';
}

export function apiEntryInDir(dir: string): string {
  return path.join(dir, 'server', 'src', 'roles', 'api-main.ts');
}

/** The startup anchor's release record (legacy layout convention). */
export function anchorActiveRelease(input: {
  anchorDir: string;
  version: string;
  buildId: string;
  runtimeIdentity: RuntimeIdentityLike;
}): ActiveRelease {
  const { anchorDir, runtimeIdentity } = input;
  return {
    releaseAnchor: anchorDir,
    releaseBuildKey: runtimeIdentity.runtimeBuildKey ?? input.buildId ?? '',
    buildId: input.buildId,
    version: input.version,
    apiDir: anchorDir,
    webDir: path.join(anchorDir, 'web', 'dist'),
    ...(runtimeIdentity.runtimeBuildKey ? { runtimeBuildKey: runtimeIdentity.runtimeBuildKey } : {}),
    ...(runtimeIdentity.runtimeBuiltAt ? { runtimeBuiltAt: runtimeIdentity.runtimeBuiltAt } : {}),
    ...(runtimeIdentity.runtimePlatform ? { runtimePlatform: runtimeIdentity.runtimePlatform } : {}),
    ...(runtimeIdentity.runtimeArch ? { runtimeArch: runtimeIdentity.runtimeArch } : {}),
    ...(runtimeIdentity.runtimeLauncher ? { runtimeLauncher: runtimeIdentity.runtimeLauncher } : {}),
  };
}

export type UsabilityProbe = (target: string, kind: 'file' | 'directory') => Promise<boolean>;

async function defaultProbe(target: string, kind: 'file' | 'directory'): Promise<boolean> {
  try {
    const info = await stat(target);
    if (kind === 'file') {
      await access(target);
      return info.isFile();
    }
    return info.isDirectory();
  } catch {
    return false;
  }
}

/** A recorded release is usable when its API entry and web directory exist. */
export async function isUsableActiveRelease(
  release: ActiveRelease,
  probe: UsabilityProbe = defaultProbe,
): Promise<boolean> {
  if (!release.apiDir || !release.webDir) return false;
  const apiEntry = apiEntryInDir(release.apiDir);
  const [apiOk, webOk] = await Promise.all([probe(apiEntry, 'file'), probe(release.webDir, 'directory')]);
  return apiOk && webOk;
}

export interface ResolveActiveReleaseInput {
  anchorDir: string;
  version: string;
  buildId: string;
  runtimeIdentity: RuntimeIdentityLike;
  previous: SupervisorState | null;
  /** Recorded API was identity-verified and is being taken over. */
  takeoverLiveApi: boolean;
  /** Incomplete handoff record recovered by this start. */
  handoffRecovery: boolean;
  probe?: UsabilityProbe;
}

export interface ResolvedActiveRelease {
  activeRelease: ActiveRelease;
  path: 'a' | 'b';
  reason: 'recorded' | 'anchor' | 'recorded_unusable';
}

export async function resolveActiveRelease(input: ResolveActiveReleaseInput): Promise<ResolvedActiveRelease> {
  const anchor = anchorActiveRelease({
    anchorDir: input.anchorDir,
    version: input.version,
    buildId: input.buildId,
    runtimeIdentity: input.runtimeIdentity,
  });
  if ((input.takeoverLiveApi || input.handoffRecovery) && input.previous) {
    const recorded = input.previous.activeRelease;
    if (await isUsableActiveRelease(recorded, input.probe)) {
      return {
        activeRelease: { ...recorded },
        path: 'a',
        reason: 'recorded',
      };
    }
    return { activeRelease: anchor, path: 'b', reason: 'recorded_unusable' };
  }
  return { activeRelease: anchor, path: 'b', reason: 'anchor' };
}

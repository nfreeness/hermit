/**
 * Resolves the active release for a Supervisor start.
 *
 * Path a (recorded): takeover of a live recorded API or handoff recovery when
 * the recorded activeRelease and its api/web directories are still usable.
 * Path b (anchor): cold start, old-shell `switch`, missing/unusable record or
 * a dead/mismatched recorded API — the startup anchor becomes the release.
 *
 * With F4a on and a valid anchor `.hermit-release.json`, lost path b reads the
 * role dirs (`api/<dir>`, `web/<webBuildKey>`) and release identity from the
 * manifest (`b_release`); a missing/corrupt manifest or an old anchor falls
 * back to the legacy whole-tree layout (`b_legacy`). Path a keeps the recorded
 * release and only borrows role keys from the recorded anchor's manifest.
 */
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { RELEASE_MARKER_FILE, readReleaseManifest, type ReleaseManifest } from '@hermit/runtime/manifest';
import type { ReleaseRoleKeys } from './role-keys.js';
import type { ActiveRelease, RollbackTarget, SupervisorState } from './schema.js';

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

function roleKeysFromManifest(manifest: ReleaseManifest): ReleaseRoleKeys {
  return {
    supervisorBuildKey: manifest.supervisorBuildKey,
    apiBuildKey: manifest.apiBuildKey,
    webBuildKey: manifest.webBuildKey,
    runnerBuildKey: manifest.runnerBuildKey,
    releaseBuildKey: manifest.releaseBuildKey,
  };
}

/** Manifest `dirs` are relative to `runtime/` (the anchor's parent directory). */
function manifestRoleDir(anchorDir: string, relative: string): string {
  return path.join(path.dirname(path.resolve(anchorDir)), ...relative.split('/'));
}

/** Runner role directory from the manifest; null when the release has no runner role. */
function runnerDirFromManifest(anchorDir: string, manifest: ReleaseManifest): string | null {
  return manifest.dirs.runner ? manifestRoleDir(anchorDir, manifest.dirs.runner) : null;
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
  /** F4a: read anchor `.hermit-release.json` and adopt role directories. */
  roleLayout?: boolean;
  probe?: UsabilityProbe;
}

export interface ResolvedActiveRelease {
  activeRelease: ActiveRelease;
  path: 'a' | 'b';
  /** Log/report granularity: recorded, anchor release manifest, or anchor legacy layout. */
  activeReleasePath: 'a' | 'b_release' | 'b_legacy';
  layout: 'role' | 'legacy';
  roleKeys: ReleaseRoleKeys | null;
  /** Resolved runner role directory (`runtime/runner/<dir>`); null for legacy/runnerless releases. */
  runnerDir: string | null;
  supervisorBuildKey: string;
  releaseManifest: ReleaseManifest | null;
  reason: 'recorded' | 'anchor' | 'recorded_unusable';
}

export async function resolveActiveRelease(input: ResolveActiveReleaseInput): Promise<ResolvedActiveRelease> {
  const roleLayout = input.roleLayout === true;
  const legacySupervisorBuildKey = input.runtimeIdentity.runtimeBuildKey ?? input.buildId;

  const resolveAnchor = (reason: 'anchor' | 'recorded_unusable'): ResolvedActiveRelease => {
    if (roleLayout) {
      const manifest = readReleaseManifest(input.anchorDir);
      if (manifest) {
        const apiDir = manifestRoleDir(input.anchorDir, manifest.dirs.api);
        const webDir = manifestRoleDir(input.anchorDir, manifest.dirs.web);
        return {
          activeRelease: {
            releaseAnchor: input.anchorDir,
            releaseBuildKey: manifest.releaseBuildKey,
            buildId: manifest.buildId,
            version: manifest.appVersion,
            apiDir,
            webDir,
            runtimeBuildKey: manifest.releaseBuildKey,
            runtimeBuiltAt: manifest.builtAt,
            runtimePlatform: manifest.platform,
            runtimeArch: manifest.arch,
            ...(input.runtimeIdentity.runtimeLauncher
              ? { runtimeLauncher: input.runtimeIdentity.runtimeLauncher }
              : {}),
          },
          path: 'b',
          activeReleasePath: 'b_release',
          layout: 'role',
          roleKeys: roleKeysFromManifest(manifest),
          runnerDir: runnerDirFromManifest(input.anchorDir, manifest),
          supervisorBuildKey: manifest.supervisorBuildKey,
          releaseManifest: manifest,
          reason,
        };
      }
    }
    return {
      activeRelease: anchorActiveRelease({
        anchorDir: input.anchorDir,
        version: input.version,
        buildId: input.buildId,
        runtimeIdentity: input.runtimeIdentity,
      }),
      path: 'b',
      activeReleasePath: 'b_legacy',
      layout: 'legacy',
      roleKeys: null,
      runnerDir: null,
      supervisorBuildKey: legacySupervisorBuildKey,
      releaseManifest: null,
      reason,
    };
  };

  if ((input.takeoverLiveApi || input.handoffRecovery) && input.previous) {
    const recorded = input.previous.activeRelease;
    if (await isUsableActiveRelease(recorded, input.probe)) {
      if (roleLayout) {
        const manifest = readReleaseManifest(recorded.releaseAnchor);
        if (manifest) {
          const expectedApiDir = path.resolve(manifestRoleDir(recorded.releaseAnchor, manifest.dirs.api));
          const expectedWebDir = path.resolve(manifestRoleDir(recorded.releaseAnchor, manifest.dirs.web));
          const matches =
            manifest.releaseBuildKey === recorded.releaseBuildKey &&
            manifest.buildId === recorded.buildId &&
            path.resolve(recorded.apiDir) === expectedApiDir &&
            path.resolve(recorded.webDir) === expectedWebDir;
          if (!matches) return resolveAnchor('recorded_unusable');
          return {
            activeRelease: { ...recorded },
            path: 'a',
            activeReleasePath: 'a',
            layout: 'role',
            roleKeys: roleKeysFromManifest(manifest),
            runnerDir: runnerDirFromManifest(recorded.releaseAnchor, manifest),
            supervisorBuildKey: manifest.supervisorBuildKey,
            releaseManifest: manifest,
            reason: 'recorded',
          };
        }
      }
      return {
        activeRelease: { ...recorded },
        path: 'a',
        activeReleasePath: 'a',
        layout: 'legacy',
        roleKeys: null,
        runnerDir: null,
        supervisorBuildKey: legacySupervisorBuildKey,
        releaseManifest: null,
        reason: 'recorded',
      };
    }
    return resolveAnchor('recorded_unusable');
  }
  return resolveAnchor('anchor');
}

export type RollbackTargetValidation =
  | { ok: true; layout: 'role' | 'legacy'; releaseManifest: ReleaseManifest | null }
  | { ok: false; reason: string };

/**
 * Validate a carried `api.rollbackTarget` against the state directory: the
 * anchor directory must exist and the recorded pairing must be usable. Role
 * pairings require a valid `.hermit-release.json` that matches all five
 * fields; legacy pairings require the whole-tree layout with no manifest.
 */
export async function validateRollbackTarget(
  stateDir: string,
  target: RollbackTarget,
  probe: UsabilityProbe = defaultProbe,
): Promise<RollbackTargetValidation> {
  const root = path.resolve(stateDir);
  const anchorDir = path.join(root, ...target.releaseAnchor.split('/'));
  const apiDir = path.join(root, ...target.apiDir.split('/'));
  const webDir = path.join(root, ...target.webDir.split('/'));
  if (!(await probe(anchorDir, 'directory'))) return { ok: false, reason: 'rollback_anchor_missing' };
  const manifestPath = path.join(anchorDir, RELEASE_MARKER_FILE);
  const manifestPresent = await probe(manifestPath, 'file');
  if (manifestPresent) {
    const manifest = readReleaseManifest(anchorDir);
    if (!manifest) return { ok: false, reason: 'rollback_manifest_invalid' };
    const matches =
      manifest.releaseBuildKey === target.releaseBuildKey &&
      manifest.buildId === target.buildId &&
      target.apiDir === `runtime/${manifest.dirs.api}` &&
      target.webDir === `runtime/${manifest.dirs.web}`;
    if (!matches) return { ok: false, reason: 'rollback_target_mismatch' };
    const [apiOk, webOk] = await Promise.all([probe(apiEntryInDir(apiDir), 'file'), probe(webDir, 'directory')]);
    if (!apiOk || !webOk) return { ok: false, reason: 'rollback_target_unusable' };
    return { ok: true, layout: 'role', releaseManifest: manifest };
  }
  if (target.apiDir.startsWith('runtime/api/')) {
    // Role-layout apiDir without a release manifest cannot be verified.
    return { ok: false, reason: 'rollback_manifest_missing' };
  }
  const legacy = target.apiDir === target.releaseAnchor && target.webDir === `${target.releaseAnchor}/web/dist`;
  if (!legacy) return { ok: false, reason: 'rollback_target_mismatch' };
  const [apiOk, webOk] = await Promise.all([probe(apiEntryInDir(apiDir), 'file'), probe(webDir, 'directory')]);
  if (!apiOk || !webOk) return { ok: false, reason: 'rollback_target_unusable' };
  return { ok: true, layout: 'legacy', releaseManifest: null };
}
